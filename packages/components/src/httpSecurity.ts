import dns from 'dns'
import http from 'http'
import https from 'https'
import net from 'net'
import { Duplex } from 'stream'
import fetch, { RequestInit, Response } from 'node-fetch'

const NON_PUBLIC_IPV4_RANGES: [string, number][] = [
    ['0.0.0.0', 8],
    ['10.0.0.0', 8],
    ['100.64.0.0', 10],
    ['127.0.0.0', 8],
    ['169.254.0.0', 16],
    ['172.16.0.0', 12],
    ['192.0.0.0', 24],
    ['192.0.2.0', 24],
    ['192.88.99.0', 24],
    ['192.168.0.0', 16],
    ['198.18.0.0', 15],
    ['198.51.100.0', 24],
    ['203.0.113.0', 24],
    ['224.0.0.0', 4],
    ['240.0.0.0', 4]
]

const NON_PUBLIC_IPV6_RANGES: [string, number][] = [
    ['2001::', 23],
    ['2001:db8::', 32],
    ['2002::', 16],
    ['3fff::', 20]
]

const NAT64_PREFIX = '64:ff9b::'

const deniedAddresses = new net.BlockList()
for (const [address, prefix] of NON_PUBLIC_IPV4_RANGES) {
    deniedAddresses.addSubnet(address, prefix, 'ipv4')
    // NAT64 translates 64:ff9b::/96 to the embedded IPv4 address
    const [a, b, c, d] = address.split('.').map(Number)
    const embedded = `${NAT64_PREFIX}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`
    deniedAddresses.addSubnet(embedded, 96 + prefix, 'ipv6')
}
for (const [address, prefix] of NON_PUBLIC_IPV6_RANGES) {
    deniedAddresses.addSubnet(address, prefix, 'ipv6')
}

// IPv4-mapped addresses are matched against the IPv4 rules by BlockList
const publicIPv6Ranges = new net.BlockList()
publicIPv6Ranges.addSubnet('2000::', 3, 'ipv6')
publicIPv6Ranges.addSubnet('::ffff:0:0', 96, 'ipv6')
publicIPv6Ranges.addSubnet(NAT64_PREFIX, 96, 'ipv6')

export function isPublicAddress(address: string): boolean {
    if (address.includes('%')) return false
    switch (net.isIP(address)) {
        case 4:
            return !deniedAddresses.check(address, 'ipv4')
        case 6:
            return publicIPv6Ranges.check(address, 'ipv6') && !deniedAddresses.check(address, 'ipv6')
        default:
            return false
    }
}

class NonPublicAddressError extends Error {
    code = 'ERR_NON_PUBLIC_ADDRESS'

    constructor(host: string) {
        super(`Refusing to connect to ${host}: it does not resolve to a public address`)
    }
}

type LookupCallback = (err: NodeJS.ErrnoException | null, address?: string | dns.LookupAddress[], family?: number) => void

// The check runs inside the lookup used for the connection, so the address that was checked is the one connected to.
function publicOnlyLookup(hostname: string, options: dns.LookupOptions | number | LookupCallback, callback?: LookupCallback) {
    if (typeof options === 'function') {
        callback = options
        options = {}
    }
    const lookupOptions: dns.LookupOptions = typeof options === 'number' ? { family: options } : options
    const done = callback as LookupCallback
    dns.lookup(hostname, { ...lookupOptions, all: true }, (err, addresses) => {
        if (err) return done(err)
        if (!addresses.length || addresses.some((entry) => !isPublicAddress(entry.address))) {
            return done(new NonPublicAddressError(hostname))
        }
        if (lookupOptions.all) return done(null, addresses)
        done(null, addresses[0].address, addresses[0].family)
    })
}

type ConnectionCallback = (err: Error | null, stream: Duplex) => void

function guardConnection(
    options: any,
    callback: ConnectionCallback | undefined,
    connect: (options: any, callback?: ConnectionCallback) => any
) {
    const host = String(options.host ?? '').replace(/^\[(.*)\]$/, '$1')
    // net.connect skips the lookup for IP literals
    if (net.isIP(host) && !isPublicAddress(host)) {
        const error = new NonPublicAddressError(host)
        if (!callback) throw error
        callback(error, undefined as unknown as Duplex)
        return undefined
    }
    return connect({ ...options, lookup: publicOnlyLookup }, callback)
}

class PublicOnlyHttpAgent extends http.Agent {
    createConnection(options: http.ClientRequestArgs, callback?: ConnectionCallback): Duplex | null | undefined {
        return guardConnection(options, callback, (opts, cb) => (http.Agent.prototype as any).createConnection.call(this, opts, cb))
    }
}

class PublicOnlyHttpsAgent extends https.Agent {
    createConnection(options: https.RequestOptions, callback?: ConnectionCallback): Duplex | null | undefined {
        return guardConnection(options, callback, (opts, cb) => (https.Agent.prototype as any).createConnection.call(this, opts, cb))
    }
}

const publicOnlyHttpAgent = new PublicOnlyHttpAgent()
const publicOnlyHttpsAgent = new PublicOnlyHttpsAgent()

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])
const MAX_REDIRECTS = 5

function parseHttpUrl(url: string, base?: URL): URL {
    const parsed = new URL(String(url).trim(), base)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new Error(`Refusing to request ${parsed.protocol} URL: only http and https are allowed`)
    }
    if (parsed.username || parsed.password) {
        throw new Error('Refusing to request a URL that contains credentials')
    }
    return parsed
}

/**
 * Fetch a URL that is not trusted (for example, one chosen by an LLM).
 * Only http(s) URLs whose host resolves to public addresses are requested, redirects are re-checked
 * hop by hop, and `headers` are only sent to the origin of the initial URL.
 */
export async function fetchPublicUrl(url: string, init: Omit<RequestInit, 'agent' | 'redirect'> = {}): Promise<Response> {
    const initial = parseHttpUrl(url)
    let current = initial
    let method = (init.method ?? 'GET').toUpperCase()
    let body = init.body

    for (let redirects = 0; ; redirects++) {
        const res = await fetch(current.href, {
            ...init,
            method,
            body,
            headers: current.origin === initial.origin ? init.headers : undefined,
            redirect: 'manual',
            agent: (target: URL) => (target.protocol === 'http:' ? publicOnlyHttpAgent : publicOnlyHttpsAgent)
        })
        const location = res.headers.get('location')
        if (!REDIRECT_STATUSES.has(res.status) || !location) return res
        if (redirects >= MAX_REDIRECTS) throw new Error(`Too many redirects while requesting ${initial.href}`)

        res.body.resume()
        current = parseHttpUrl(location, current)
        if (res.status === 303 || ((res.status === 301 || res.status === 302) && method === 'POST')) {
            method = 'GET'
            body = undefined
        }
    }
}

/** Origins of the http(s) URLs written in operator-provided text such as API documentation. */
export function getOriginsInText(text: string): Set<string> {
    const origins = new Set<string>()
    for (const match of String(text ?? '').match(/https?:\/\/[^\s"'<>`)\]]+/gi) ?? []) {
        try {
            origins.add(new URL(match).origin)
        } catch {
            // not a URL
        }
    }
    return origins
}

export function isOriginInText(url: string, text: string): boolean {
    try {
        return getOriginsInText(text).has(new URL(String(url).trim()).origin)
    } catch {
        return false
    }
}

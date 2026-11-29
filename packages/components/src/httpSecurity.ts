import dns from 'node:dns'
import http from 'node:http'
import https from 'node:https'
import net from 'node:net'
import fetch, { RequestInit, Response } from 'node-fetch'
import { CallbackManagerForChainRun } from '@langchain/core/callbacks/manager'
import { ChainValues } from '@langchain/core/utils/types'
import { APIChain } from 'langchain/chains'

const DENIED_IPV4_SUBNETS: [string, number][] = [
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

// IPv4-mapped addresses (::ffff:0:0/96) are matched against the IPv4 rules by BlockList itself.
// NAT64, 6to4 and Teredo embed an IPv4 address that may be internal, so they are denied outright.
const DENIED_IPV6_SUBNETS: [string, number][] = [
    ['::', 96],
    ['64:ff9b::', 96],
    ['64:ff9b:1::', 48],
    ['100::', 64],
    ['2001::', 23],
    ['2001:db8::', 32],
    ['2002::', 16],
    ['fc00::', 7],
    ['fe80::', 10],
    ['fec0::', 10],
    ['ff00::', 8]
]

const deniedAddresses = new net.BlockList()
for (const [network, prefix] of DENIED_IPV4_SUBNETS) deniedAddresses.addSubnet(network, prefix, 'ipv4')
for (const [network, prefix] of DENIED_IPV6_SUBNETS) deniedAddresses.addSubnet(network, prefix, 'ipv6')

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])
const DEFAULT_MAX_REDIRECTS = 10

export class BlockedRequestError extends Error {
    constructor(message: string) {
        super(message)
        this.name = 'BlockedRequestError'
    }
}

const stripBrackets = (host: string) => host.replace(/^\[(.*)\]$/, '$1')

/**
 * Returns true for loopback, private, link-local (including cloud metadata), shared, reserved,
 * documentation, multicast and transition addresses, and for anything that is not an IP address.
 */
export const isDeniedAddress = (address: string): boolean => {
    const ip = stripBrackets(address)
    const family = net.isIP(ip)
    if (!family) return true
    try {
        return deniedAddresses.check(ip, family === 4 ? 'ipv4' : 'ipv6')
    } catch {
        return true
    }
}

const guardedLookup = (hostname: string, options: dns.LookupOptions, callback: (...args: any[]) => void) => {
    dns.lookup(hostname, { ...options, all: true }, (err, addresses) => {
        if (err) return callback(err)
        const list = addresses as dns.LookupAddress[]
        if (!list.length || list.some((entry) => isDeniedAddress(entry.address))) {
            return callback(new BlockedRequestError(`Request to ${hostname} blocked: it resolves to a non-public address`))
        }
        if (options.all) return callback(null, list)
        callback(null, list[0].address, list[0].family)
    })
}

/**
 * Validates the address of every socket at the moment it is opened: IP literals directly, and host
 * names through the lookup that the socket then connects with, so the checked address is the one used.
 */
const guardConnection = (options: any, callback: (err: Error | null, socket?: any) => void, connect: Function, agent: any) => {
    const host = stripBrackets(String(options.host ?? options.hostname ?? ''))
    if (options.socketPath || !host || (net.isIP(host) && isDeniedAddress(host))) {
        callback(new BlockedRequestError(`Request to ${host || options.socketPath} blocked: non-public address`))
        return undefined
    }
    return connect.call(agent, { ...options, lookup: guardedLookup }, callback)
}

class GuardedHttpAgent extends http.Agent {
    createConnection(options: any, callback: any) {
        return guardConnection(options, callback, (http.Agent.prototype as any).createConnection, this)
    }
}

class GuardedHttpsAgent extends https.Agent {
    createConnection(options: any, callback: any) {
        return guardConnection(options, callback, (https.Agent.prototype as any).createConnection, this)
    }
}

export const guardedHttpAgent = new GuardedHttpAgent()
export const guardedHttpsAgent = new GuardedHttpsAgent()

/**
 * axios settings that restrict a request, and every redirect it follows, to public addresses.
 * Proxies are disabled because the proxy, not this process, would then pick the destination.
 */
export const guardedAxiosConfig = {
    httpAgent: guardedHttpAgent,
    httpsAgent: guardedHttpsAgent,
    proxy: false as const
}

const parseHttpUrl = (url: string): URL => {
    let parsed: URL
    try {
        parsed = new URL(url)
    } catch {
        throw new BlockedRequestError(`Request blocked: invalid URL`)
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new BlockedRequestError(`Request blocked: only http and https URLs are allowed`)
    }
    return parsed
}

/** Host names of the http(s) URLs in operator-written text, such as API documentation. */
export const hostsInText = (text?: string): string[] => {
    const hosts = new Set<string>()
    for (const match of (text ?? '').matchAll(/https?:\/\/[^\s"'`<>()[\]{}]+/gi)) {
        try {
            hosts.add(new URL(match[0]).hostname)
        } catch {
            // not a URL
        }
    }
    return [...hosts]
}

export const hostOf = (url?: string): string[] => {
    try {
        return url ? [new URL(url).hostname] : []
    } catch {
        return []
    }
}

export interface SecureFetchOptions {
    /**
     * Hosts chosen by the flow author. They may be internal and receive `init.headers`.
     * Any other host must resolve to public addresses only and never receives `init.headers`.
     */
    trustedHosts?: string[]
    maxRedirects?: number
}

/**
 * fetch for URLs that a model or chat user can influence. Only http(s) is allowed, redirects are
 * followed manually and each hop is checked again, and once a hop leaves the trusted hosts every
 * later hop is treated as untrusted.
 */
export const secureFetch = async (url: string, init: RequestInit = {}, options: SecureFetchOptions = {}): Promise<Response> => {
    const trustedHosts = new Set(options.trustedHosts ?? [])
    const maxRedirects = options.maxRedirects ?? DEFAULT_MAX_REDIRECTS
    let target = parseHttpUrl(url)
    let trusted = trustedHosts.has(target.hostname)
    let method = (init.method ?? 'GET').toUpperCase()
    let body = init.body

    for (let redirects = 0; ; redirects++) {
        if (!trusted && net.isIP(stripBrackets(target.hostname)) && isDeniedAddress(target.hostname)) {
            throw new BlockedRequestError(`Request to ${target.hostname} blocked: non-public address`)
        }

        const res = await fetch(target.href, {
            ...init,
            method,
            body,
            headers: trusted ? init.headers : undefined,
            redirect: 'manual',
            agent: trusted ? undefined : (parsed: URL) => (parsed.protocol === 'http:' ? guardedHttpAgent : guardedHttpsAgent)
        })

        const location = res.headers.get('location')
        if (!REDIRECT_STATUSES.has(res.status) || !location) return res
        res.body?.resume()
        if (redirects >= maxRedirects) throw new BlockedRequestError(`Request blocked: too many redirects`)

        target = parseHttpUrl(new URL(location, target).href)
        trusted = trusted && trustedHosts.has(target.hostname)
        if (res.status === 303 || ((res.status === 301 || res.status === 302) && method === 'POST')) {
            method = 'GET'
            body = undefined
        }
    }
}

/**
 * langchain's APIChain fetches whatever URL the model writes, with the configured headers, and has
 * no hook for the request. Replace its _call so every instance in this process uses secureFetch and
 * only the hosts named in the operator's API docs are trusted.
 */
APIChain.prototype._call = async function (this: APIChain, values: ChainValues, runManager?: CallbackManagerForChainRun) {
    const question = values[this.inputKey]
    const api_url = await this.apiRequestChain.predict({ question, api_docs: this.apiDocs }, runManager?.getChild('request'))
    let api_response: string
    try {
        const res = await secureFetch(api_url.trim(), { headers: this.headers }, { trustedHosts: hostsInText(this.apiDocs) })
        api_response = await res.text()
    } catch (error) {
        api_response = `${error}`
    }
    const answer = await this.apiAnswerChain.predict(
        { question, api_docs: this.apiDocs, api_url, api_response },
        runManager?.getChild('response')
    )
    return { [this.outputKey]: answer }
}

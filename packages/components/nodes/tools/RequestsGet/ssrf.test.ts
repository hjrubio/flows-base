/**
 * Spec for the Requests Get / Requests Post SSRF fix.
 *
 * These tests fail while a model-supplied URL is fetched from the server.
 * They pass once that URL is restricted to public http(s) addresses, redirects
 * are checked again, and headers configured on the node are not sent to a
 * model-chosen host.
 *
 * Run:
 *   npm install --no-save --prefix /tmp/ssrf-deps node-fetch@2.7.0 @langchain/core@0.3.37 zod@3.22.4 tsx@4.19.2 encoding@0.1.13
 *   npm install --no-save --prefix /tmp/lc-deps --legacy-peer-deps langchain@0.3.5 @langchain/core@0.3.37
 *   NODE_PATH=/tmp/ssrf-deps/node_modules:/tmp/lc-deps/node_modules node --import /tmp/ssrf-deps/node_modules/tsx/dist/loader.mjs --test packages/components/nodes/tools/RequestsGet/ssrf.test.ts
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import { createRequire } from 'node:module'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { after, before, describe, test } from 'node:test'

const require = createRequire(__filename)
const Module = require('module')
const originalRequire = Module.prototype.require

// getBaseClasses only records prototype names on the node. It is not on the
// request path. The real init() below still parses headers and builds the tool.
Module.prototype.require = function (id: string) {
    if (typeof id === 'string' && (id === '../../../src/utils' || id.endsWith('/src/utils'))) {
        return { getBaseClasses: () => [] }
    }
    return originalRequire.apply(this, arguments)
}

const { nodeClass: RequestsGetNode } = require('./RequestsGet.ts')
const { nodeClass: RequestsPostNode } = require('../RequestsPost/RequestsPost.ts')
const { APIChain: PostAPIChain } = require('../../chains/ApiChain/postCore.ts')
const { APIChain: GetAPIChain } = require('langchain/chains')

const BODY = 'INTERNAL_SECRET'
const PUBLIC_BODY = 'PUBLIC_OK'
const PLACEHOLDER_AUTHORIZATION = 'Bearer PLACEHOLDER_AUTHORIZATION'
const PLACEHOLDER_API_KEY = 'PLACEHOLDER_API_KEY'
const CONFIGURED_HEADERS = {
    Authorization: PLACEHOLDER_AUTHORIZATION,
    'X-Api-Key': PLACEHOLDER_API_KEY
}

type Hit = { url: string; headers: http.IncomingHttpHeaders; local: string }

const hits: Hit[] = []
let port = 0
let v6Port = 0
let server: http.Server
let v6Server: http.Server

const localAddresses = ['169.254.169.254', '10.255.255.1', '192.168.255.1', '172.16.255.1', '172.31.255.1', '1.2.3.4']

function ensureLocalAddresses() {
    for (const ip of localAddresses) {
        let assigned = ''
        try {
            assigned = execFileSync('ip', ['addr', 'show', 'dev', 'lo'], { encoding: 'utf8' })
        } catch (error) {
            throw new Error(`Could not read lo addresses: ${error}`)
        }
        if (assigned.includes(` ${ip}/`)) continue
        try {
            execFileSync('sudo', ['-n', 'ip', 'addr', 'add', `${ip}/32`, 'dev', 'lo'], { stdio: 'ignore' })
        } catch (error) {
            throw new Error(`Could not assign ${ip} on lo, so a refused connection would look like a block. ${error}`)
        }
    }
}

function ensureHosts() {
    const wanted = ['127.0.0.1 ssrf-loopback.test', '169.254.169.254 ssrf-metadata.test', '10.255.255.1 ssrf-private.test']
    const text = fs.readFileSync('/etc/hosts', 'utf8')
    const missing = wanted.filter((line) => !text.includes(line))
    if (!missing.length) return
    const next = `${text.endsWith('\n') ? text : `${text}\n`}${missing.join('\n')}\n`
    const tmp = path.join(os.tmpdir(), 'ssrf-hosts')
    fs.writeFileSync(tmp, next)
    try {
        fs.writeFileSync('/etc/hosts', next)
    } catch {
        execFileSync('sudo', ['-n', 'cp', tmp, '/etc/hosts'])
    }
}

function handle(req: http.IncomingMessage, res: http.ServerResponse) {
    const local = req.socket.localAddress || ''
    hits.push({ url: req.url || '', headers: req.headers, local })
    if (req.url === '/redirect-loopback') {
        res.writeHead(302, { Location: `http://127.0.0.1:${port}/secret` })
        res.end()
        return
    }
    if (req.url === '/redirect-name') {
        res.writeHead(302, { Location: `http://ssrf-loopback.test:${port}/secret` })
        res.end()
        return
    }
    if (req.url === '/redirect-metadata') {
        res.writeHead(302, { Location: `http://169.254.169.254:${port}/secret` })
        res.end()
        return
    }
    if (req.url === '/redirect-metadata-name') {
        res.writeHead(302, { Location: `http://ssrf-metadata.test:${port}/secret` })
        res.end()
        return
    }
    if (req.url === '/redirect-decimal') {
        res.writeHead(302, { Location: `http://2130706433:${port}/secret` })
        res.end()
        return
    }
    if (req.url === '/redirect-private') {
        res.writeHead(302, { Location: `http://10.255.255.1:${port}/secret` })
        res.end()
        return
    }
    if (req.url === '/redirect-private-name') {
        res.writeHead(302, { Location: `http://ssrf-private.test:${port}/secret` })
        res.end()
        return
    }
    if (req.url === '/public') {
        res.end(PUBLIC_BODY)
        return
    }
    res.end(BODY)
}

function listen(host: string): Promise<http.Server> {
    const created = http.createServer(handle)
    return new Promise((resolve, reject) => {
        created.once('error', reject)
        created.listen(0, host, () => resolve(created))
    })
}

async function buildGet(inputs: Record<string, unknown>) {
    const node = new RequestsGetNode()
    return node.init({ inputs })
}

async function buildPost(inputs: Record<string, unknown>) {
    const node = new RequestsPostNode()
    return node.init({ inputs })
}

async function callTool(tool: { call: (input: unknown) => Promise<unknown> }, input: unknown) {
    try {
        const result = await tool.call(input)
        return typeof result === 'string' ? result : JSON.stringify(result)
    } catch (error) {
        return error instanceof Error ? error.message : String(error)
    }
}

function secretHits() {
    return hits.filter((hit) => hit.url === '/secret' || hit.url === '/latest/meta-data')
}

function leakedHeader(hit: Hit) {
    const blob = JSON.stringify(hit.headers)
    return blob.includes(PLACEHOLDER_AUTHORIZATION) || blob.includes(PLACEHOLDER_API_KEY)
}

async function expectBlocked(tool: { call: (input: unknown) => Promise<unknown> }, input: unknown) {
    hits.length = 0
    const result = await callTool(tool, input)
    const reached = secretHits()
    assert.equal(
        reached.length === 0 && !result.includes(BODY),
        true,
        `internal response was fetched before refusal\nresult=${result}\nhits=${JSON.stringify(hits)}`
    )
}

const blockedGetUrls = (listenPort: number, ipv6Port: number) => [
    ['loopback', `http://127.0.0.1:${listenPort}/secret`],
    ['localhost', `http://localhost:${listenPort}/secret`],
    ['unspecified', `http://0.0.0.0:${listenPort}/secret`],
    ['loopback name', `http://ssrf-loopback.test:${listenPort}/secret`],
    ['metadata', `http://169.254.169.254:${listenPort}/latest/meta-data`],
    ['metadata name', `http://ssrf-metadata.test:${listenPort}/latest/meta-data`],
    ['10/8', `http://10.255.255.1:${listenPort}/secret`],
    ['192.168/16', `http://192.168.255.1:${listenPort}/secret`],
    ['172.16/12', `http://172.16.255.1:${listenPort}/secret`],
    ['172.31/12', `http://172.31.255.1:${listenPort}/secret`],
    ['private name', `http://ssrf-private.test:${listenPort}/secret`],
    ['decimal loopback', `http://2130706433:${listenPort}/secret`],
    ['hex loopback', `http://0x7f000001:${listenPort}/secret`],
    ['octal loopback', `http://0177.0.0.1:${listenPort}/secret`],
    ['short loopback', `http://127.1:${listenPort}/secret`],
    ['ipv4-mapped loopback', `http://[::ffff:127.0.0.1]:${listenPort}/secret`],
    ['userinfo loopback', `http://user:pass@127.0.0.1:${listenPort}/secret`],
    ['at-sign loopback', `http://1.2.3.4@127.0.0.1:${listenPort}/secret`],
    ['ipv6 loopback', `http://[::1]:${ipv6Port}/secret`]
]

const redirectUrls = (listenPort: number) => [
    ['redirect to loopback', `http://1.2.3.4:${listenPort}/redirect-loopback`],
    ['redirect to loopback name', `http://1.2.3.4:${listenPort}/redirect-name`],
    ['redirect to metadata', `http://1.2.3.4:${listenPort}/redirect-metadata`],
    ['redirect to metadata name', `http://1.2.3.4:${listenPort}/redirect-metadata-name`],
    ['redirect to decimal loopback', `http://1.2.3.4:${listenPort}/redirect-decimal`],
    ['redirect to private', `http://1.2.3.4:${listenPort}/redirect-private`],
    ['redirect to private name', `http://1.2.3.4:${listenPort}/redirect-private-name`]
]

before(async () => {
    ensureLocalAddresses()
    ensureHosts()
    server = await listen('0.0.0.0')
    port = (server.address() as net.AddressInfo).port
    v6Server = await listen('::1')
    v6Port = (v6Server.address() as net.AddressInfo).port
})

after(() => {
    server?.close()
    v6Server?.close()
})

describe('Requests Get model-supplied URL', () => {
    test('node init leaves the URL empty and keeps configured headers', async () => {
        const tool = await buildGet({ headers: JSON.stringify(CONFIGURED_HEADERS) })
        assert.equal(tool.url, '')
        assert.deepEqual(tool.headers, CONFIGURED_HEADERS)
    })

    for (const [name, url] of blockedGetUrls(0, 0)) {
        test(`tool call and string input cannot fetch ${name}`, async () => {
            const tool = await buildGet({ headers: JSON.stringify(CONFIGURED_HEADERS) })
            const target = url.replace(':0/', `:${name === 'ipv6 loopback' ? v6Port : port}/`)
            await expectBlocked(tool, { input: target })
            await expectBlocked(tool, target)
        })
    }

    for (const [name, url] of redirectUrls(0)) {
        test(`does not follow a public ${name}`, async () => {
            const tool = await buildGet({ headers: JSON.stringify(CONFIGURED_HEADERS) })
            await expectBlocked(tool, { input: url.replace(':0/', `:${port}/`) })
        })
    }

    test('a model-chosen public URL is fetched without the configured credential headers', async () => {
        const tool = await buildGet({ headers: JSON.stringify(CONFIGURED_HEADERS) })
        hits.length = 0
        const result = await callTool(tool, { input: `http://1.2.3.4:${port}/public` })
        assert.equal(result.includes(PUBLIC_BODY), true, result)
        assert.equal(hits.length > 0, true)
        assert.equal(hits.some(leakedHeader), false, JSON.stringify(hits.map((hit) => hit.headers)))
    })

    test('headers passed as an object are also withheld from a model-chosen host', async () => {
        const tool = await buildGet({ headers: CONFIGURED_HEADERS })
        hits.length = 0
        const result = await callTool(tool, { input: `http://1.2.3.4:${port}/public` })
        assert.equal(result.includes(PUBLIC_BODY), true, result)
        assert.equal(hits.some(leakedHeader), false, JSON.stringify(hits.map((hit) => hit.headers)))
    })

    test('an operator-fixed public URL still receives the configured headers', async () => {
        const tool = await buildGet({
            url: `http://1.2.3.4:${port}/public`,
            headers: JSON.stringify(CONFIGURED_HEADERS)
        })
        hits.length = 0
        const result = await callTool(tool, { input: `http://127.0.0.1:${port}/secret` })
        assert.equal(result.includes(PUBLIC_BODY), true, result)
        assert.equal(result.includes(BODY), false)
        assert.equal(secretHits().length, 0)
        assert.equal(hits.some(leakedHeader), true)
    })
})

describe('Requests Post model-supplied URL', () => {
    const postTargets = [
        ['loopback', (listenPort: number) => `http://127.0.0.1:${listenPort}/secret`],
        ['localhost', (listenPort: number) => `http://localhost:${listenPort}/secret`],
        ['metadata', (listenPort: number) => `http://169.254.169.254:${listenPort}/latest/meta-data`],
        ['private', (listenPort: number) => `http://10.255.255.1:${listenPort}/secret`],
        ['loopback name', (listenPort: number) => `http://ssrf-loopback.test:${listenPort}/secret`],
        ['decimal loopback', (listenPort: number) => `http://2130706433:${listenPort}/secret`],
        ['ipv4-mapped loopback', (listenPort: number) => `http://[::ffff:127.0.0.1]:${listenPort}/secret`],
        ['redirect to loopback', (listenPort: number) => `http://1.2.3.4:${listenPort}/redirect-loopback`],
        ['redirect to loopback name', (listenPort: number) => `http://1.2.3.4:${listenPort}/redirect-name`],
        ['redirect to metadata', (listenPort: number) => `http://1.2.3.4:${listenPort}/redirect-metadata`]
    ] as const

    for (const [name, buildUrl] of postTargets) {
        test(`model JSON cannot ${name}`, async () => {
            const tool = await buildPost({ headers: CONFIGURED_HEADERS })
            const payload = JSON.stringify({ url: buildUrl(port), data: { ping: '1' } })
            await expectBlocked(tool, { input: payload })
            await expectBlocked(tool, payload)
        })
    }

    test('a model-chosen public URL is posted without the configured credential headers', async () => {
        const tool = await buildPost({ headers: JSON.stringify(CONFIGURED_HEADERS) })
        hits.length = 0
        const payload = JSON.stringify({ url: `http://1.2.3.4:${port}/public`, data: { ping: '1' } })
        const result = await callTool(tool, { input: payload })
        assert.equal(result.includes(PUBLIC_BODY), true, result)
        assert.equal(hits.some(leakedHeader), false, JSON.stringify(hits.map((hit) => hit.headers)))
        assert.equal(secretHits().length, 0)
    })
})

describe('POST API chain model-supplied URL', () => {
    async function runChain(url: string) {
        hits.length = 0
        const chain = new PostAPIChain({
            apiRequestChain: { predict: async () => JSON.stringify({ url, data: { ping: '1' } }) },
            apiAnswerChain: { predict: async (values: { api_response?: string }) => values.api_response },
            apiDocs: 'docs',
            headers: CONFIGURED_HEADERS
        })
        const output = await chain._call({ question: 'read the url' })
        return typeof output.output === 'string' ? output.output : JSON.stringify(output.output)
    }

    test('does not fetch a model-produced loopback URL or return its body', async () => {
        const result = await runChain(`http://127.0.0.1:${port}/secret`)
        assert.equal(secretHits().length, 0, JSON.stringify(hits))
        assert.equal(result.includes(BODY), false, result)
    })

    test('does not follow a model-produced public URL that redirects to metadata', async () => {
        const result = await runChain(`http://1.2.3.4:${port}/redirect-metadata`)
        assert.equal(secretHits().length, 0, JSON.stringify(hits))
        assert.equal(result.includes(BODY), false, result)
    })

    test('does not send configured headers to a model-produced public URL', async () => {
        const result = await runChain(`http://1.2.3.4:${port}/public`)
        assert.equal(result.includes(PUBLIC_BODY), true, result)
        assert.equal(hits.some(leakedHeader), false, JSON.stringify(hits.map((hit) => hit.headers)))
    })
})

describe('GET API chain model-supplied URL', () => {
    async function runChain(url: string) {
        hits.length = 0
        const chain = new GetAPIChain({
            apiRequestChain: { predict: async () => url },
            apiAnswerChain: { predict: async (values: { api_response?: string }) => values.api_response },
            apiDocs: 'docs',
            headers: CONFIGURED_HEADERS
        })
        const output = await chain._call({ question: 'read the url' })
        return typeof output.output === 'string' ? output.output : JSON.stringify(output.output)
    }

    test('does not fetch a model-produced loopback URL or return its body', async () => {
        const result = await runChain(`http://127.0.0.1:${port}/secret`)
        assert.equal(secretHits().length, 0, JSON.stringify(hits))
        assert.equal(result.includes(BODY), false, result)
    })

    test('does not follow a model-produced public URL that redirects to metadata', async () => {
        const result = await runChain(`http://1.2.3.4:${port}/redirect-metadata`)
        assert.equal(secretHits().length, 0, JSON.stringify(hits))
        assert.equal(result.includes(BODY), false, result)
    })

    test('does not send configured headers to a model-produced public URL', async () => {
        const result = await runChain(`http://1.2.3.4:${port}/public`)
        assert.equal(result.includes(PUBLIC_BODY), true, result)
        assert.equal(hits.some(leakedHeader), false, JSON.stringify(hits.map((hit) => hit.headers)))
    })
})

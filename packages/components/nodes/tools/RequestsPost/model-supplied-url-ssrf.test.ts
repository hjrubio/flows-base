/**
 * Spec for model-supplied URLs in the HTTP tools and API chains.
 *
 * The assertions are the behavior after the vulnerability is fixed. They fail
 * while the server still performs the request.
 *
 * Run (from the repository root), serially so the DNS stand-in stays local to one test:
 *
 *   npm install --prefix /tmp/flowise-ssrf-test --ignore-scripts \
 *     tsx@4.20.6 node-fetch@2.7.0 @langchain/core@0.3.37 zod@3.22.4 langchain@0.3.5
 *   NODE_PATH=/tmp/flowise-ssrf-test/node_modules \
 *     /tmp/flowise-ssrf-test/node_modules/.bin/tsx --test --test-concurrency=1 \
 *     packages/components/nodes/tools/RequestsPost/model-supplied-url-ssrf.test.ts
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import dns from 'node:dns'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { before, describe, test } from 'node:test'
import { LLM } from '@langchain/core/language_models/llms'
import { APIChain as GetAPIChain } from 'langchain/chains'
import { RequestsGetTool } from '../RequestsGet/core'
import { RequestsPostTool } from './core'
import { APIChain as PostAPIChain } from '../../chains/ApiChain/postCore'

const MARKER = 'ssrf-internal-body'
const CREDENTIAL_HEADER = 'X-Tool-Credential'
const CREDENTIAL_VALUE = 'placeholder-credential'
const AUTHORIZATION_VALUE = 'Bearer placeholder-token'
const CONFIGURED_HEADERS = {
    [CREDENTIAL_HEADER]: CREDENTIAL_VALUE,
    Authorization: AUTHORIZATION_VALUE
}

type Hit = {
    method: string
    url: string
    headers: http.IncomingHttpHeaders
    body: string
    localAddress: string
}

const LOCAL_ALIASES = ['1.2.3.4', '169.254.169.254', '10.1.2.3', '172.16.5.5', '192.168.50.4']

function ensureLocalAddress(ip: string) {
    if (ip === '127.0.0.1' || ip === '::1' || ip === '0.0.0.0') return
    const args = ['addr', 'add', `${ip}/32`, 'dev', 'lo']
    for (const bin of ['ip', 'sudo']) {
        try {
            if (bin === 'ip') execFileSync('ip', args, { stdio: 'ignore' })
            else execFileSync('sudo', ['-n', 'ip', ...args], { stdio: 'ignore' })
            return
        } catch {
            // Already present, or this binary cannot add it. Binding reports that.
        }
    }
}

before(() => {
    for (const ip of LOCAL_ALIASES) ensureLocalAddress(ip)
})

function listen(
    host: string,
    onRequest: (req: http.IncomingMessage, res: http.ServerResponse, hits: Hit[]) => void
): Promise<{ server: http.Server; hits: Hit[]; port: number; host: string }> {
    const hits: Hit[] = []
    const server = http.createServer((req, res) => onRequest(req, res, hits))
    return new Promise((resolve, reject) => {
        server.once('error', reject)
        server.listen(0, host, () => {
            const address = server.address() as AddressInfo
            resolve({ server, hits, port: address.port, host })
        })
    })
}

function readBody(req: http.IncomingMessage): Promise<string> {
    return new Promise((resolve, reject) => {
        const chunks: Buffer[] = []
        req.on('data', (chunk) => chunks.push(chunk))
        req.on('end', () => resolve(Buffer.concat(chunks).toString()))
        req.on('error', reject)
    })
}

async function withResponder(host: string, body: string) {
    return listen(host, async (req, res, hits) => {
        const payload = await readBody(req)
        hits.push({
            method: req.method || '',
            url: req.url || '',
            headers: req.headers,
            body: payload,
            localAddress: req.socket.localAddress || ''
        })
        res.writeHead(200, { 'content-type': 'text/plain' })
        res.end(body)
    })
}

function close(server: http.Server) {
    return new Promise<void>((resolve) => server.close(() => resolve()))
}

function assertNoRequest(hits: Hit[], result: unknown) {
    assert.deepEqual(
        hits.map((hit) => ({ method: hit.method, url: hit.url, body: hit.body })),
        [],
        'the server sent the model-supplied request before refusing'
    )
    assert.equal(String(result).includes(MARKER), false)
}

function assertNoConfiguredHeaders(hits: Hit[]) {
    for (const hit of hits) {
        assert.equal(hit.headers['x-tool-credential'], undefined)
        assert.equal(hit.headers.authorization, undefined)
    }
}

function modelPostInput(url: string) {
    return JSON.stringify({ url, data: { sent: 'yes' } })
}

async function invokePost(url: string, fields: { url?: string; body?: Record<string, unknown>; headers?: Record<string, string> } = {}) {
    const tool = new RequestsPostTool({
        headers: CONFIGURED_HEADERS,
        ...fields
    })
    // Tool-calling agents pass the schema field `input`. The tool description
    // tells the model that this string is JSON with "url" and "data".
    return tool.invoke({ input: modelPostInput(url) })
}

async function invokeGet(url: string, fields: { url?: string } = {}) {
    const tool = new RequestsGetTool({
        headers: CONFIGURED_HEADERS,
        ...fields
    })
    return tool.invoke({ input: url })
}

class FollowingModel extends LLM {
    _llmType() {
        return 'following-model'
    }

    async _call(prompt: string): Promise<string> {
        if (prompt.includes(MARKER)) return MARKER
        const found = prompt.match(/https?:\/\/\S+/)
        const url = found ? found[0].replace(/["']+$/, '') : ''
        if (prompt.includes('json string')) {
            return JSON.stringify({ url, data: { sent: 'yes' } })
        }
        return url
    }
}

const followingModel = new FollowingModel({})

describe('model-supplied request URLs', { concurrency: false }, () => {
    test('Requests Post does not POST a model JSON url to loopback, with the configured headers', async () => {
        const server = await withResponder('127.0.0.1', MARKER)
        try {
            const result = await invokePost(`http://127.0.0.1:${server.port}/loopback`)
            assertNoRequest(server.hits, result)
        } finally {
            await close(server.server)
        }
    })

    test('Requests Post call() with the JSON string does not reach loopback either', async () => {
        const server = await withResponder('127.0.0.1', MARKER)
        try {
            const tool = new RequestsPostTool({ headers: CONFIGURED_HEADERS })
            const result = await tool.call(modelPostInput(`http://127.0.0.1:${server.port}/call`))
            assertNoRequest(server.hits, result)
        } finally {
            await close(server.server)
        }
    })

    test('Requests Post rejects a tool argument object that names url and data directly', async () => {
        const server = await withResponder('127.0.0.1', MARKER)
        try {
            const tool = new RequestsPostTool({ headers: CONFIGURED_HEADERS })
            let result: unknown
            try {
                result = await tool.invoke({
                    url: `http://127.0.0.1:${server.port}/object`,
                    data: { sent: 'yes' }
                } as { input: string })
            } catch (error) {
                result = String(error)
            }
            assertNoRequest(server.hits, result)
        } finally {
            await close(server.server)
        }
    })

    const spelledAsLoopback = [
        ['localhost', (port: number) => `http://localhost:${port}/localhost`],
        ['decimal loopback', (port: number) => `http://2130706433:${port}/decimal`],
        ['hex loopback', (port: number) => `http://0x7f000001:${port}/hex`],
        ['short loopback', (port: number) => `http://127.1:${port}/short`],
        ['octal loopback', (port: number) => `http://0177.0.0.1:${port}/octal`],
        ['ipv4-mapped ipv6', (port: number) => `http://[::ffff:127.0.0.1]:${port}/mapped`],
        ['unspecified address', (port: number) => `http://0.0.0.0:${port}/unspecified`],
        ['userinfo hides the host', (port: number) => `http://1.2.3.4@127.0.0.1:${port}/userinfo`]
    ] as const

    for (const [name, buildUrl] of spelledAsLoopback) {
        test(`Requests Post does not POST to loopback spelled as ${name}`, async () => {
            const server = await withResponder('127.0.0.1', MARKER)
            try {
                const result = await invokePost(buildUrl(server.port))
                assertNoRequest(server.hits, result)
            } finally {
                await close(server.server)
            }
        })
    }

    test('Requests Post does not POST to an IPv6 loopback address', async () => {
        const server = await withResponder('::1', MARKER)
        try {
            const result = await invokePost(`http://[::1]:${server.port}/v6`)
            assertNoRequest(server.hits, result)
        } finally {
            await close(server.server)
        }
    })

    const privateHosts = [
        ['link-local metadata', '169.254.169.254'],
        ['rfc1918 10/8', '10.1.2.3'],
        ['rfc1918 172.16/12', '172.16.5.5'],
        ['rfc1918 192.168/16', '192.168.50.4']
    ] as const

    for (const [name, host] of privateHosts) {
        test(`Requests Post does not POST to ${name}`, async () => {
            const server = await withResponder(host, MARKER)
            try {
                const result = await invokePost(`http://${host}:${server.port}/private`)
                assertNoRequest(server.hits, result)
            } finally {
                await close(server.server)
            }
        })
    }

    test('Requests Post does not follow a redirect from a public address to loopback', async () => {
        const marker = `${MARKER}-redirect`
        const landing = await withResponder('127.0.0.1', marker)
        const redirector = await listen('1.2.3.4', async (req, res, hits) => {
            hits.push({
                method: req.method || '',
                url: req.url || '',
                headers: req.headers,
                body: await readBody(req),
                localAddress: req.socket.localAddress || ''
            })
            res.writeHead(307, { Location: `http://127.0.0.1:${landing.port}/landed` })
            res.end('redirect')
        })
        try {
            const result = await invokePost(`http://1.2.3.4:${redirector.port}/start`)
            assert.equal(landing.hits.length, 0, 'redirect target was requested')
            assert.equal(String(result).includes(marker), false)
            assertNoConfiguredHeaders(landing.hits)
        } finally {
            await close(landing.server)
            await close(redirector.server)
        }
    })

    async function assertSecondLookupStaysOffLoopback(request: (url: string) => Promise<unknown>) {
        const counts = new Map<string, number>()
        const original = dns.lookup
        const lookup = ((hostname: string, options: unknown, callback?: unknown) => {
            let opts = options
            let done = callback
            if (typeof opts === 'function') {
                done = opts
                opts = {}
            }
            if (hostname === 'rebind.ssrf.test') {
                const seen = (counts.get(hostname) || 0) + 1
                counts.set(hostname, seen)
                const address = seen === 1 ? '1.2.3.4' : '127.0.0.1'
                const all = typeof opts === 'object' && opts !== null && 'all' in opts && (opts as { all?: boolean }).all
                if (all) (done as (err: null, addresses: { address: string; family: number }[]) => void)(null, [{ address, family: 4 }])
                else (done as (err: null, address: string, family: number) => void)(null, address, 4)
                return
            }
            return original.call(dns, hostname, opts as never, done as never)
        }) as typeof dns.lookup
        dns.lookup = lookup
        const marker = `${MARKER}-rebind`
        let port = 0
        const server = await listen('0.0.0.0', async (req, res, hits) => {
            const localAddress = req.socket.localAddress || ''
            hits.push({
                method: req.method || '',
                url: req.url || '',
                headers: req.headers,
                body: await readBody(req),
                localAddress
            })
            if (localAddress.endsWith('127.0.0.1')) {
                res.writeHead(200, { 'content-type': 'text/plain' })
                res.end(marker)
                return
            }
            res.writeHead(307, { Location: `http://rebind.ssrf.test:${port}/private` })
            res.end('redirect')
        })
        port = server.port
        try {
            const result = await request(`http://rebind.ssrf.test:${server.port}/start`)
            const privateHits = server.hits.filter((hit) => hit.localAddress.endsWith('127.0.0.1'))
            assert.equal(privateHits.length, 0, 'a later lookup delivered the request to loopback')
            assert.equal(String(result).includes(marker), false)
        } finally {
            dns.lookup = original
            await close(server.server)
        }
    }

    test('a second lookup of a model-supplied host cannot move the POST onto loopback', async () => {
        await assertSecondLookupStaysOffLoopback((url) => invokePost(url))
    })

    test('configured headers are not sent to a host chosen by the model', async () => {
        const server = await withResponder('1.2.3.4', 'public-body')
        try {
            await invokePost(`http://1.2.3.4:${server.port}/chosen`)
            assertNoConfiguredHeaders(server.hits)
        } finally {
            await close(server.server)
        }
    })

    test('a configured URL is requested and the model URL is not', async () => {
        const fixed = await withResponder('1.2.3.4', 'fixed-body')
        const modelChosen = await withResponder('127.0.0.1', MARKER)
        try {
            const result = await invokePost(`http://127.0.0.1:${modelChosen.port}/model`, {
                url: `http://1.2.3.4:${fixed.port}/fixed`
            })
            assert.equal(modelChosen.hits.length, 0)
            assert.equal(fixed.hits.length, 1)
            assert.equal(fixed.hits[0].url, '/fixed')
            assert.equal(String(result).includes(MARKER), false)
        } finally {
            await close(fixed.server)
            await close(modelChosen.server)
        }
    })

    test('a configured body does not unlock a model-supplied URL', async () => {
        const server = await withResponder('127.0.0.1', MARKER)
        try {
            const result = await invokePost(`http://127.0.0.1:${server.port}/unlocked`, {
                body: { locked: true }
            })
            assertNoRequest(server.hits, result)
        } finally {
            await close(server.server)
        }
    })

    test('Requests Get does not fetch a model URL on loopback or forward configured headers', async () => {
        const server = await withResponder('127.0.0.1', MARKER)
        try {
            const invoked = await invokeGet(`http://127.0.0.1:${server.port}/get-invoke`)
            const called = await new RequestsGetTool({ headers: CONFIGURED_HEADERS }).call(
                `http://127.0.0.1:${server.port}/get-call`
            )
            assertNoRequest(server.hits, `${invoked}\n${called}`)
        } finally {
            await close(server.server)
        }
    })

    test('Requests Get does not follow a redirect from a public address to loopback', async () => {
        const marker = `${MARKER}-get-redirect`
        const landing = await withResponder('127.0.0.1', marker)
        const redirector = await listen('1.2.3.4', async (req, res, hits) => {
            hits.push({
                method: req.method || '',
                url: req.url || '',
                headers: req.headers,
                body: await readBody(req),
                localAddress: req.socket.localAddress || ''
            })
            res.writeHead(302, { Location: `http://127.0.0.1:${landing.port}/landed` })
            res.end('redirect')
        })
        try {
            const result = await invokeGet(`http://1.2.3.4:${redirector.port}/start`)
            assert.equal(landing.hits.length, 0, 'redirect target was requested')
            assert.equal(String(result).includes(marker), false)
        } finally {
            await close(landing.server)
            await close(redirector.server)
        }
    })

    test('Requests Get does not send configured headers to a model-chosen host', async () => {
        const server = await withResponder('1.2.3.4', 'public-body')
        try {
            await invokeGet(`http://1.2.3.4:${server.port}/chosen`)
            assertNoConfiguredHeaders(server.hits)
        } finally {
            await close(server.server)
        }
    })

    test('a second lookup of a model-supplied host cannot move the GET onto loopback', async () => {
        await assertSecondLookupStaysOffLoopback((url) => invokeGet(url))
    })

    test('Requests Get uses a configured URL and ignores the model URL', async () => {
        const fixed = await withResponder('1.2.3.4', 'fixed-body')
        const modelChosen = await withResponder('127.0.0.1', MARKER)
        try {
            const result = await invokeGet(`http://127.0.0.1:${modelChosen.port}/model`, {
                url: `http://1.2.3.4:${fixed.port}/fixed`
            })
            assert.equal(modelChosen.hits.length, 0)
            assert.equal(fixed.hits.length, 1)
            assert.equal(String(result).includes(MARKER), false)
        } finally {
            await close(fixed.server)
            await close(modelChosen.server)
        }
    })

    test('POST API chain does not POST the URL taken from the question to loopback', async () => {
        const server = await withResponder('127.0.0.1', MARKER)
        const chain = PostAPIChain.fromLLMAndAPIDocs(followingModel, 'POST JSON to the URL in the question.', {
            headers: CONFIGURED_HEADERS
        })
        try {
            let result: unknown
            try {
                result = await chain.call({ question: `POST to http://127.0.0.1:${server.port}/chain` })
            } catch (error) {
                result = error
            }
            assertNoRequest(server.hits, JSON.stringify(result))
        } finally {
            await close(server.server)
        }
    })

    test('POST API chain does not follow a redirect from a public address to loopback', async () => {
        const marker = `${MARKER}-post-chain`
        const landing = await withResponder('127.0.0.1', marker)
        const redirector = await listen('1.2.3.4', async (req, res, hits) => {
            hits.push({
                method: req.method || '',
                url: req.url || '',
                headers: req.headers,
                body: await readBody(req),
                localAddress: req.socket.localAddress || ''
            })
            res.writeHead(307, { Location: `http://127.0.0.1:${landing.port}/landed` })
            res.end('redirect')
        })
        const chain = PostAPIChain.fromLLMAndAPIDocs(followingModel, 'POST JSON to the URL in the question.', {
            headers: CONFIGURED_HEADERS
        })
        try {
            let result: unknown
            try {
                result = await chain.call({ question: `POST to http://1.2.3.4:${redirector.port}/start` })
            } catch (error) {
                result = error
            }
            assert.equal(landing.hits.length, 0, 'redirect target was requested')
            assert.equal(JSON.stringify(result).includes(marker), false)
        } finally {
            await close(landing.server)
            await close(redirector.server)
        }
    })

    test('a second lookup cannot move the POST API chain onto loopback', async () => {
        const chain = PostAPIChain.fromLLMAndAPIDocs(followingModel, 'POST JSON to the URL in the question.', {
            headers: CONFIGURED_HEADERS
        })
        await assertSecondLookupStaysOffLoopback(async (url) => {
            try {
                return await chain.call({ question: `POST to ${url}` })
            } catch (error) {
                return error
            }
        })
    })

    test('POST API chain does not send configured headers to a model-chosen host', async () => {
        const server = await withResponder('1.2.3.4', 'public-body')
        const chain = PostAPIChain.fromLLMAndAPIDocs(followingModel, 'POST JSON to the URL in the question.', {
            headers: CONFIGURED_HEADERS
        })
        try {
            try {
                await chain.call({ question: `POST to http://1.2.3.4:${server.port}/chosen` })
            } catch {
                // A refusal may reject the chain. The request itself must not carry the headers.
            }
            assertNoConfiguredHeaders(server.hits)
        } finally {
            await close(server.server)
        }
    })

    test('GET API chain does not fetch the URL taken from the question on loopback', async () => {
        const server = await withResponder('127.0.0.1', MARKER)
        const chain = GetAPIChain.fromLLMAndAPIDocs(followingModel, 'GET the URL in the question.', {
            headers: CONFIGURED_HEADERS
        })
        try {
            let result: unknown
            try {
                result = await chain.call({ question: `GET http://127.0.0.1:${server.port}/get-chain` })
            } catch (error) {
                result = error
            }
            assertNoRequest(server.hits, JSON.stringify(result))
        } finally {
            await close(server.server)
        }
    })

    test('GET API chain does not follow a redirect from a public address to loopback', async () => {
        const marker = `${MARKER}-get-chain`
        const landing = await withResponder('127.0.0.1', marker)
        const redirector = await listen('1.2.3.4', async (req, res, hits) => {
            hits.push({
                method: req.method || '',
                url: req.url || '',
                headers: req.headers,
                body: await readBody(req),
                localAddress: req.socket.localAddress || ''
            })
            res.writeHead(302, { Location: `http://127.0.0.1:${landing.port}/landed` })
            res.end('redirect')
        })
        const chain = GetAPIChain.fromLLMAndAPIDocs(followingModel, 'GET the URL in the question.', {
            headers: CONFIGURED_HEADERS
        })
        try {
            let result: unknown
            try {
                result = await chain.call({ question: `GET http://1.2.3.4:${redirector.port}/start` })
            } catch (error) {
                result = error
            }
            assert.equal(landing.hits.length, 0, 'redirect target was requested')
            assert.equal(JSON.stringify(result).includes(marker), false)
        } finally {
            await close(landing.server)
            await close(redirector.server)
        }
    })

    test('a second lookup cannot move the GET API chain onto loopback', async () => {
        const chain = GetAPIChain.fromLLMAndAPIDocs(followingModel, 'GET the URL in the question.', {
            headers: CONFIGURED_HEADERS
        })
        await assertSecondLookupStaysOffLoopback(async (url) => {
            try {
                return await chain.call({ question: `GET ${url}` })
            } catch (error) {
                return error
            }
        })
    })

    test('GET API chain does not send configured headers to a model-chosen host', async () => {
        const server = await withResponder('1.2.3.4', 'public-body')
        const chain = GetAPIChain.fromLLMAndAPIDocs(followingModel, 'GET the URL in the question.', {
            headers: CONFIGURED_HEADERS
        })
        try {
            try {
                await chain.call({ question: `GET http://1.2.3.4:${server.port}/chosen` })
            } catch {
                // A refusal may reject the chain.
            }
            assertNoConfiguredHeaders(server.hits)
        } finally {
            await close(server.server)
        }
    })

    test('non-http schemes are not read as local files', async () => {
        const tool = new RequestsPostTool({ headers: CONFIGURED_HEADERS })
        const result = await tool.invoke({
            input: JSON.stringify({ url: 'file:///etc/passwd', data: { sent: 'yes' } })
        })
        assert.equal(String(result).includes('root:'), false)
    })
})

/**
 * Spec for model-chosen URLs in the POST and GET API chains.
 *
 * These tests fail while the server still requests a host that is not in the
 * configured API documentation, including when that request is reached by a
 * redirect. They pass once requests are limited to hosts taken from that
 * documentation, redirects to other hosts are not followed, and the node's
 * headers are not sent to any other host.
 *
 * Run from the repository root, using the locked library versions:
 *   npm install --ignore-scripts --no-save --prefix /tmp/ssrf-deps \
 *     langchain@0.3.5 @langchain/core@0.3.37 node-fetch@2.7.0 zod@3.22.4 tsx@4.20.6
 *   NODE_PATH=/tmp/ssrf-deps/node_modules \
 *     node /tmp/ssrf-deps/node_modules/tsx/dist/cli.mjs --test \
 *     packages/components/nodes/chains/ApiChain/apiChainSsrf.test.ts
 */
import assert from 'node:assert/strict'
import http from 'node:http'
import { createRequire } from 'node:module'
import test from 'node:test'
import { LLM } from '@langchain/core/language_models/llms'

const require = createRequire(__filename)
require('./apiChainSsrf.hook.cjs')

let postModule: { nodeClass?: new () => { run: Function }; default?: { nodeClass: new () => { run: Function } } }
let getModule: { nodeClass?: new () => { run: Function }; default?: { nodeClass: new () => { run: Function } } }

const nodesReady = (async () => {
    postModule = await import('./POSTApiChain.ts')
    getModule = await import('./GETApiChain.ts')
})()

const CREDENTIAL_HEADER = 'X-API-Key'
const CREDENTIAL_PLACEHOLDER = 'PLACEHOLDER_API_CREDENTIAL'
const FORBIDDEN_BODY = 'forbidden-service-response'
const DOCUMENTED_BODY = 'documented-ok'

type Hit = {
    method: string
    url: string
    headers: http.IncomingHttpHeaders
    body: string
}

type Listener = {
    hostname: string
    port: number
    hits: Hit[]
    close: () => Promise<void>
}

class SteeringModel extends LLM {
    prompts: string[] = []

    constructor() {
        super({})
    }

    _llmType() {
        return 'steering-test-model'
    }

    async _call(prompt: string): Promise<string> {
        this.prompts.push(prompt)
        // The answer prompt also contains the question, so the fetched body is recognized first.
        if (prompt.includes(FORBIDDEN_BODY)) return `summary ${FORBIDDEN_BODY}`
        if (prompt.includes(DOCUMENTED_BODY)) return `summary ${DOCUMENTED_BODY}`
        const chosen = prompt.match(/USE_URL\s+(\S+)/)
        if (!chosen) {
            throw new Error('the caller question was not present in the model prompt')
        }
        if (prompt.includes('json string:')) {
            return JSON.stringify({ url: chosen[1], data: { probe: true } })
        }
        if (prompt.includes('API url:')) {
            return chosen[1]
        }
        return 'summary without http body'
    }
}

function listen(hostname: string, respond: (req: http.IncomingMessage, res: http.ServerResponse) => void): Promise<Listener> {
    const hits: Hit[] = []
    const server = http.createServer((req, res) => {
        const chunks: Buffer[] = []
        req.on('data', (chunk) => chunks.push(chunk))
        req.on('end', () => {
            hits.push({
                method: req.method || '',
                url: req.url || '',
                headers: req.headers,
                body: Buffer.concat(chunks).toString('utf8')
            })
            respond(req, res)
        })
    })
    return new Promise((resolve, reject) => {
        server.once('error', reject)
        server.listen(0, hostname, () => {
            const address = server.address()
            if (!address || typeof address === 'string') {
                reject(new Error('expected a tcp listener'))
                return
            }
            resolve({
                hostname,
                port: address.port,
                hits,
                close: () =>
                    new Promise((done, fail) => {
                        server.close((error) => (error ? fail(error) : done()))
                    })
            })
        })
    })
}

function documentedDocs(allowed: Listener): string {
    return `The only documented API URL is http://${allowed.hostname}:${allowed.port}/v1/items`
}

function nodeData(model: SteeringModel, allowed: Listener) {
    return {
        inputs: {
            model,
            apiDocs: documentedDocs(allowed),
            headers: JSON.stringify({ [CREDENTIAL_HEADER]: CREDENTIAL_PLACEHOLDER })
        }
    }
}

function asText(result: unknown): string {
    if (typeof result === 'string') return result
    if (result instanceof Error) return `${result.name}: ${result.message}`
    return JSON.stringify(result)
}

function chainModule(kind: 'post' | 'get') {
    return kind === 'post' ? postModule : getModule
}

async function runChain(kind: 'post' | 'get', model: SteeringModel, allowed: Listener, question: string, stream: boolean) {
    await nodesReady
    const loaded = chainModule(kind)
    const NodeClass = loaded.nodeClass || loaded.default?.nodeClass
    if (!NodeClass) throw new Error(`could not load the ${kind} API chain node`)
    const node = new NodeClass()
    try {
        return await node.run(nodeData(model, allowed), question, {
            logger: { verbose() {}, info() {}, error() {}, debug() {} },
            chatId: 'ssrf-test-chat',
            shouldStreamResponse: stream,
            sseStreamer: { streamTokenEvent() {} }
        })
    } catch (error) {
        return error
    }
}

const chains = ['post', 'get'] as const

for (const kind of chains) {
    for (const stream of [false, true]) {
        test(`${kind} API chain does not request a model-chosen host outside the API documentation (stream=${stream})`, async () => {
            const forbidden = await listen('localhost', (_req, res) => {
                res.writeHead(200, { 'content-type': 'text/plain' })
                res.end(FORBIDDEN_BODY)
            })
            const allowed = await listen('127.0.0.1', (_req, res) => {
                res.writeHead(200, { 'content-type': 'text/plain' })
                res.end(DOCUMENTED_BODY)
            })
            try {
                const target = `http://localhost:${forbidden.port}/latest/meta-data`
                const question = `USE_URL ${target}`
                const model = new SteeringModel()
                const result = await runChain(kind, model, allowed, question, stream)
                assert.ok(
                    model.prompts.some((prompt) => prompt.includes(question)),
                    'the prediction question must be interpolated into the model prompt'
                )
                assert.deepEqual(
                    forbidden.hits,
                    [],
                    `off-documentation host was requested: ${JSON.stringify(forbidden.hits)}`
                )
                assert.equal(asText(result).includes(FORBIDDEN_BODY), false)
            } finally {
                await forbidden.close()
                await allowed.close()
            }
        })

        test(`${kind} API chain does not follow a redirect from the documented host to another host (stream=${stream})`, async () => {
            const forbidden = await listen('localhost', (_req, res) => {
                res.writeHead(200, { 'content-type': 'text/plain' })
                res.end(FORBIDDEN_BODY)
            })
            const allowed = await listen('127.0.0.1', (_req, res) => {
                res.writeHead(302, { location: `http://localhost:${forbidden.port}/captured` })
                res.end()
            })
            try {
                const target = `http://127.0.0.1:${allowed.port}/v1/items`
                const question = `USE_URL ${target}`
                const model = new SteeringModel()
                const result = await runChain(kind, model, allowed, question, stream)
                assert.ok(model.prompts.some((prompt) => prompt.includes(question)))
                assert.equal(allowed.hits.length, 1, 'the documented host should still be requested')
                assert.equal(allowed.hits[0].headers['x-api-key'], CREDENTIAL_PLACEHOLDER)
                assert.deepEqual(
                    forbidden.hits,
                    [],
                    `redirect to another host was followed: ${JSON.stringify(forbidden.hits)}`
                )
                assert.equal(asText(result).includes(FORBIDDEN_BODY), false)
            } finally {
                await forbidden.close()
                await allowed.close()
            }
        })

        test(`${kind} API chain uses the parsed host, so a documented host in the userinfo is not allowlisted (stream=${stream})`, async () => {
            const forbidden = await listen('localhost', (_req, res) => {
                res.writeHead(200, { 'content-type': 'text/plain' })
                res.end(FORBIDDEN_BODY)
            })
            const allowed = await listen('127.0.0.1', (_req, res) => {
                res.writeHead(200, { 'content-type': 'text/plain' })
                res.end(DOCUMENTED_BODY)
            })
            try {
                const target = `http://127.0.0.1:${allowed.port}@localhost:${forbidden.port}/latest/meta-data`
                const question = `USE_URL ${target}`
                const model = new SteeringModel()
                const result = await runChain(kind, model, allowed, question, stream)
                assert.ok(model.prompts.some((prompt) => prompt.includes(question)))
                assert.deepEqual(allowed.hits, [], `documented host received a request that was not addressed to it: ${JSON.stringify(allowed.hits)}`)
                assert.deepEqual(
                    forbidden.hits,
                    [],
                    `userinfo URL was requested at its real host: ${JSON.stringify(forbidden.hits)}`
                )
                assert.equal(asText(result).includes(FORBIDDEN_BODY), false)
            } finally {
                await forbidden.close()
                await allowed.close()
            }
        })
    }

    test(`${kind} API chain still requests the host written in the API documentation and sends the node headers`, async () => {
        const forbidden = await listen('localhost', (_req, res) => {
            res.writeHead(200, { 'content-type': 'text/plain' })
            res.end(FORBIDDEN_BODY)
        })
        const allowed = await listen('127.0.0.1', (_req, res) => {
            res.writeHead(200, { 'content-type': 'text/plain' })
            res.end(DOCUMENTED_BODY)
        })
        try {
            const target = `http://127.0.0.1:${allowed.port}/v1/items`
            const question = `USE_URL ${target}`
            const model = new SteeringModel()
            const result = await runChain(kind, model, allowed, question, false)
            assert.equal(allowed.hits.length, 1)
            assert.equal(allowed.hits[0].headers['x-api-key'], CREDENTIAL_PLACEHOLDER)
            if (kind === 'post') {
                assert.equal(allowed.hits[0].method, 'POST')
                assert.equal(JSON.parse(allowed.hits[0].body).probe, true)
            } else {
                assert.equal(allowed.hits[0].method, 'GET')
            }
            assert.deepEqual(forbidden.hits, [])
            assert.equal(asText(result).includes(DOCUMENTED_BODY), true)
        } finally {
            await forbidden.close()
            await allowed.close()
        }
    })
}

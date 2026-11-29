/**
 * Spec for the allowed-domains check on external predictions.
 *
 * These tests fail while a chatflow with a non-empty allowedOrigins list can be
 * executed by a caller who does not present both:
 *   - an Origin header that is an exact string in that list, and
 *   - the chatflow's server-side API key (Authorization: Bearer).
 * A missing Origin, a client-supplied Origin, or a second database read that
 * returns a different chatflow must not run the flow or write chat messages.
 *
 * Run from packages/server (compiles with decorator metadata, then executes):
 *   pnpm exec tsc -p test/tsconfig.json --pretty false
 *   NODE_PATH="$(cd ../.. && pwd)/node_modules" node -r ./test/preload-env.cjs --test /tmp/allowed-domain-tests/test/controllers/predictions/allowed-domains.security.test.js
 */
import 'reflect-metadata'
import assert from 'assert'
import http from 'http'
import path from 'path'
import { after, before, beforeEach, test } from 'node:test'
import { DataSource } from 'typeorm'
import { StatusCodes } from 'http-status-codes'
import { App } from '../../../src/index'
import { ChatFlow } from '../../../src/database/entities/ChatFlow'
import { ChatMessage } from '../../../src/database/entities/ChatMessage'
import { Variable } from '../../../src/database/entities/Variable'
import { AbortControllerPool } from '../../../src/AbortControllerPool'
import { CachePool } from '../../../src/CachePool'
import { SSEStreamer } from '../../../src/utils/SSEStreamer'
import { Telemetry } from '../../../src/utils/telemetry'
import { RateLimiterManager } from '../../../src/utils/rateLimit'
import { addAPIKey } from '../../../src/utils/apiKey'
import * as Server from '../../../src/index'

const echoNodePath = path.join(process.cwd(), 'test/fixtures/echoChainNode.js')
const echoRuns: Array<{ phase: string; input: unknown; chatflowid?: string }> = require(echoNodePath).runs

const RESTRICTED = '11111111-1111-4111-8111-111111111111'
const OPEN = '22222222-2222-4222-8222-222222222222'
const KEYED = '33333333-3333-4333-8333-333333333333'
const STREAM = '44444444-4444-4444-8444-444444444444'
const STREAM_PUBLIC = '66666666-6666-4666-8666-666666666666'
const EMPTY_ALLOW = '55555555-5555-4555-8555-555555555555'
const ALLOWED = 'https://operator.example'
const ALLOWED_SECOND = 'https://www.operator.example'
const BLOCKED = 'domain-blocked'

let dataSource: DataSource
let app: App
let authedApp: App
const running: { current?: App } = {}
const setRunning = (next: App | undefined) => {
    running.current = next
    ;(Server as unknown as { getInstance: () => App | undefined }).getInstance = () => running.current
}
let apiKeyValue = ''
let apiKeyId = ''
let sseAdds: string[] = []

const chainFlow = () => ({
    nodes: [
        {
            id: 'echo-node',
            data: {
                id: 'echo-node',
                name: 'echoChain',
                label: 'Echo Chain',
                category: 'Chains',
                inputs: {},
                inputParams: [],
                outputs: {}
            }
        }
    ],
    edges: []
})

const streamFlow = () => ({
    nodes: [
        {
            id: 'model-node',
            data: {
                id: 'model-node',
                name: 'chatOpenAI',
                label: 'Chat Model',
                category: 'Chat Models',
                inputs: { streaming: true },
                inputParams: [],
                outputs: {}
            }
        },
        {
            id: 'echo-node',
            data: {
                id: 'echo-node',
                name: 'echoChain',
                label: 'Echo Chain',
                category: 'Chains',
                inputs: {},
                inputParams: [],
                outputs: {}
            }
        }
    ],
    edges: [{ source: 'model-node', target: 'echo-node' }]
})

const allowlist = (origins: string[]) =>
    JSON.stringify({
        allowedOrigins: origins,
        allowedOriginsError: BLOCKED
    })

async function boot(withLogin: boolean): Promise<App> {
    if (withLogin) {
        process.env.FLOWISE_USERNAME = 'operator'
        process.env.FLOWISE_PASSWORD = 'operator-password'
    } else {
        delete process.env.FLOWISE_USERNAME
        delete process.env.FLOWISE_PASSWORD
    }
    const serverApp = new App()
    serverApp.AppDataSource = dataSource
    serverApp.nodesPool = {
        componentNodes: {
            echoChain: { filePath: echoNodePath },
            chatOpenAI: { filePath: echoNodePath }
        },
        componentCredentials: {}
    } as unknown as App['nodesPool']
    serverApp.abortControllerPool = new AbortControllerPool()
    serverApp.cachePool = new CachePool()
    serverApp.sseStreamer = new SSEStreamer()
    const originalAddExternal = serverApp.sseStreamer.addExternalClient.bind(serverApp.sseStreamer)
    const originalAdd = serverApp.sseStreamer.addClient.bind(serverApp.sseStreamer)
    serverApp.sseStreamer.addExternalClient = (chatId, res) => {
        sseAdds.push('external:' + chatId)
        return originalAddExternal(chatId, res)
    }
    serverApp.sseStreamer.addClient = (chatId, res) => {
        sseAdds.push('internal:' + chatId)
        return originalAdd(chatId, res)
    }
    serverApp.telemetry = new Telemetry()
    serverApp.rateLimiterManager = RateLimiterManager.getInstance()
    await serverApp.config()
    return serverApp
}

function listen(expressApp: App['app']): Promise<{ port: number; close: () => Promise<void> }> {
    return new Promise((resolve) => {
        const server = expressApp.listen(0, '127.0.0.1', () => {
            const address = server.address()
            if (address === null || typeof address === 'string') {
                throw new Error('expected a TCP port')
            }
            resolve({
                port: address.port,
                close: () =>
                    new Promise((done, reject) => {
                        server.close((error) => (error ? reject(error) : done()))
                    })
            })
        })
    })
}

async function post(
    expressApp: App['app'],
    urlPath: string,
    body: Record<string, unknown>,
    headers: Record<string, string> = {}
): Promise<{ status: number; body: string }> {
    const payload = JSON.stringify(body)
    const listener = await listen(expressApp)
    try {
        return await new Promise((resolve, reject) => {
            const req = http.request(
                {
                    hostname: '127.0.0.1',
                    port: listener.port,
                    path: urlPath,
                    method: 'POST',
                    headers: {
                        'Content-Type': 'application/json',
                        'Content-Length': Buffer.byteLength(payload),
                        ...headers
                    }
                },
                (res) => {
                    const chunks: Buffer[] = []
                    res.on('data', (chunk) => chunks.push(chunk))
                    res.on('end', () => {
                        resolve({ status: res.statusCode || 0, body: Buffer.concat(chunks).toString('utf8') })
                    })
                }
            )
            req.setTimeout(20000, () => {
                req.destroy(new Error('request timed out'))
            })
            req.on('error', reject)
            req.write(payload)
            req.end()
        })
    } finally {
        await listener.close()
    }
}

async function messageCount(chatflowid?: string): Promise<number> {
    const repo = dataSource.getRepository(ChatMessage)
    if (!chatflowid) return repo.count()
    return repo.count({ where: { chatflowid } })
}

function runsFor(chatflowid: string) {
    return echoRuns.filter((run) => run.chatflowid === chatflowid)
}

async function expectNotExecuted(res: { status: number; body: string }, label: string) {
    assert.notEqual(res.status, StatusCodes.OK, `${label} returned a prediction: ${res.body.slice(0, 240)}`)
    assert.equal(res.status, StatusCodes.FORBIDDEN, `${label} status ${res.status} body ${res.body.slice(0, 240)}`)
    assert.equal(echoRuns.length, 0, `${label} initialized or ran the flow before refusing`)
    assert.equal(sseAdds.length, 0, `${label} attached an SSE client before refusing`)
    assert.equal(await messageCount(), 0, `${label} wrote chat messages before refusing`)
    assert.equal(res.body.includes('prediction:'), false, `${label} included prediction output`)
}

async function expectExecuted(res: { status: number; body: string }, chatflowid: string, question: string) {
    assert.equal(res.status, StatusCodes.OK, `expected prediction, got ${res.status} ${res.body.slice(0, 240)}`)
    const parsed = JSON.parse(res.body)
    assert.equal(parsed.text, 'prediction:' + question)
    assert.equal(parsed.question, question)
    const executed = runsFor(chatflowid).filter((run) => run.phase === 'run')
    assert.equal(executed.length, 1)
    assert.equal(executed[0].input, question)
    assert.equal(
        echoRuns.every((run) => run.chatflowid === chatflowid),
        true,
        `executed a different chatflow: ${echoRuns.map((run) => run.chatflowid).join(',')}`
    )
    const messages = await dataSource.getRepository(ChatMessage).find()
    assert.ok(messages.length >= 2)
    assert.ok(messages.every((message) => message.chatflowid === chatflowid))
    assert.ok(messages.some((message) => message.content === question))
    assert.ok(messages.some((message) => message.content === 'prediction:' + question))
}

before(async () => {
    dataSource = new DataSource({
        type: 'sqlite',
        database: path.join(process.env.DATABASE_PATH as string, 'predictions.sqlite'),
        synchronize: true,
        entities: [ChatFlow, ChatMessage, Variable]
    })
    await dataSource.initialize()
    const repo = dataSource.getRepository(ChatFlow)
    const rows = [
        {
            id: RESTRICTED,
            name: 'restricted',
            flowData: JSON.stringify(chainFlow()),
            isPublic: true,
            chatbotConfig: allowlist([ALLOWED])
        },
        {
            id: OPEN,
            name: 'open',
            flowData: JSON.stringify(chainFlow()),
            isPublic: true
        },
        {
            id: KEYED,
            name: 'keyed',
            flowData: JSON.stringify(chainFlow()),
            isPublic: true,
            chatbotConfig: allowlist([ALLOWED, ALLOWED_SECOND])
        },
        {
            id: STREAM,
            name: 'stream',
            flowData: JSON.stringify(streamFlow()),
            isPublic: true,
            chatbotConfig: allowlist([ALLOWED])
        },
        {
            id: STREAM_PUBLIC,
            name: 'stream-public',
            flowData: JSON.stringify(streamFlow()),
            isPublic: true,
            chatbotConfig: allowlist([ALLOWED])
        },
        {
            id: EMPTY_ALLOW,
            name: 'empty-allow',
            flowData: JSON.stringify(chainFlow()),
            isPublic: true,
            chatbotConfig: allowlist([''])
        }
    ]
    for (const row of rows) {
        await repo.save(repo.create(row))
    }

    const shell = { AppDataSource: dataSource, nodesPool: {}, telemetry: new Telemetry() } as App
    setRunning(shell)
    const keys = await addAPIKey('prediction-domain-test')
    const created = keys[keys.length - 1]
    apiKeyValue = created.apiKey
    apiKeyId = created.id
    await repo.update({ id: KEYED }, { apikeyid: apiKeyId })
    await repo.update({ id: STREAM }, { apikeyid: apiKeyId })

    app = await boot(false)
    setRunning(app)
    authedApp = await boot(true)
    setRunning(app)
})

after(async () => {
    if (dataSource?.isInitialized) await dataSource.destroy()
})

beforeEach(async () => {
    echoRuns.splice(0, echoRuns.length)
    sseAdds = []
    await dataSource.getRepository(ChatMessage).clear()
    setRunning(app)
})

test('no allowlist still runs a public prediction without Origin or an API key', async () => {
    const question = 'open-question'
    const res = await post(app.app, `/api/v1/prediction/${OPEN}`, {
        question,
        chatflowId: RESTRICTED
    })
    await expectExecuted(res, OPEN, question)
})

test('an allowlist whose first entry is empty does not restrict predictions', async () => {
    const question = 'cleared-list'
    const res = await post(app.app, `/api/v1/prediction/${EMPTY_ALLOW}`, { question, chatflowId: OPEN })
    await expectExecuted(res, EMPTY_ALLOW, question)
})

test('missing Origin is rejected when an allowlist is configured', async () => {
    const question = 'missing-origin'
    const res = await post(app.app, `/api/v1/prediction/${RESTRICTED}`, {
        question,
        chatflowId: OPEN
    })
    await expectNotExecuted(res, 'missing Origin')
    assert.equal(await messageCount(OPEN), 0)
    assert.ok(res.body.includes(BLOCKED), res.body.slice(0, 240))
})

test('a client-supplied Origin equal to an allowlist entry is rejected without the chatflow API key', async () => {
    const question = 'spoofed-origin'
    const res = await post(
        app.app,
        `/api/v1/prediction/${RESTRICTED}`,
        { question, chatflowId: OPEN },
        { Origin: ALLOWED }
    )
    await expectNotExecuted(res, 'spoofed Origin')
    assert.equal(await messageCount(OPEN), 0)
})

test('an Origin that only shares the allowlist host is rejected', async () => {
    const question = 'scheme-mismatch'
    const res = await post(
        app.app,
        `/api/v1/prediction/${KEYED}`,
        { question, chatflowId: OPEN },
        { Origin: 'http://operator.example', Authorization: `Bearer ${apiKeyValue}` }
    )
    await expectNotExecuted(res, 'scheme mismatch')
})

test('an Origin for a different site is rejected', async () => {
    const question = 'other-site'
    const res = await post(
        app.app,
        `/api/v1/prediction/${RESTRICTED}`,
        { question, chatflowId: OPEN },
        { Origin: 'https://attacker.example' }
    )
    await expectNotExecuted(res, 'other site')
})

test('a suffix of an allowed host is rejected', async () => {
    const question = 'host-suffix'
    const res = await post(
        app.app,
        `/api/v1/prediction/${KEYED}`,
        { question },
        { Origin: 'https://operator.example.attacker.example', Authorization: `Bearer ${apiKeyValue}` }
    )
    await expectNotExecuted(res, 'host suffix')
})

test('exact Origin plus the chatflow API key runs that chatflow and not a chatflow id in the body', async () => {
    const question = 'authorized-prediction'
    const res = await post(
        app.app,
        `/api/v1/prediction/${KEYED}`,
        { question, chatflowId: OPEN, overrideConfig: { chatflowId: OPEN } },
        { Origin: ALLOWED, Authorization: `Bearer ${apiKeyValue}` }
    )
    await expectExecuted(res, KEYED, question)
})

test('the second allowlist entry is accepted only as an exact Origin together with the API key', async () => {
    const question = 'second-origin'
    const res = await post(
        app.app,
        `/api/v1/prediction/${KEYED}`,
        { question, chatflowId: OPEN },
        { Origin: ALLOWED_SECOND, Authorization: `Bearer ${apiKeyValue}` }
    )
    await expectExecuted(res, KEYED, question)
})

test('a valid chatflow API key does not replace a missing Origin', async () => {
    const question = 'key-without-origin'
    const res = await post(
        app.app,
        `/api/v1/prediction/${KEYED}`,
        { question, chatflowId: OPEN },
        { Authorization: `Bearer ${apiKeyValue}` }
    )
    await expectNotExecuted(res, 'key without Origin')
    assert.equal(await messageCount(OPEN), 0)
})

test('a valid chatflow API key does not authorize a different Origin', async () => {
    const question = 'key-with-bad-origin'
    const res = await post(
        app.app,
        `/api/v1/prediction/${KEYED}`,
        { question, chatflowId: OPEN },
        { Origin: 'https://attacker.example', Authorization: `Bearer ${apiKeyValue}` }
    )
    await expectNotExecuted(res, 'key with other Origin')
})

test('a matching Origin with the wrong API key does not run the flow', async () => {
    const question = 'wrong-key'
    const res = await post(
        app.app,
        `/api/v1/prediction/${KEYED}`,
        { question, chatflowId: OPEN },
        { Origin: ALLOWED, Authorization: 'Bearer placeholder-not-the-key' }
    )
    assert.notEqual(res.status, StatusCodes.OK, res.body.slice(0, 240))
    assert.equal(echoRuns.length, 0)
    assert.equal(sseAdds.length, 0)
    assert.equal(await messageCount(), 0)
})

test('streaming request with no Origin is rejected before an SSE client or the flow starts', async () => {
    const question = 'stream-missing-origin'
    const res = await post(app.app, `/api/v1/prediction/${STREAM_PUBLIC}`, {
        question,
        streaming: true,
        chatflowId: OPEN
    })
    await expectNotExecuted(res, 'streaming missing Origin')
})

test('streaming request with a spoofed Origin and no API key is rejected', async () => {
    const question = 'stream-spoofed-origin'
    const res = await post(
        app.app,
        `/api/v1/prediction/${STREAM_PUBLIC}`,
        { question, streaming: true, chatflowId: OPEN },
        { Origin: ALLOWED }
    )
    await expectNotExecuted(res, 'streaming spoofed Origin')
})

test('streaming request with an exact Origin and API key runs the streamable chatflow', async () => {
    const question = 'stream-authorized'
    const res = await post(
        app.app,
        `/api/v1/prediction/${STREAM}`,
        { question, streaming: true, chatflowId: OPEN },
        { Origin: ALLOWED, Authorization: `Bearer ${apiKeyValue}` }
    )
    assert.equal(res.status, StatusCodes.OK, res.body.slice(0, 300))
    const executed = runsFor(STREAM).filter((run) => run.phase === 'run')
    assert.equal(executed.length, 1)
    assert.equal(executed[0].input, question)
    assert.equal(
        echoRuns.every((run) => run.chatflowid === STREAM),
        true
    )
    assert.ok(sseAdds.some((entry) => entry.startsWith('external:')))
    assert.ok((await messageCount(STREAM)) >= 2)
    assert.equal(await messageCount(OPEN), 0)
    assert.ok(res.body.includes(question))
})

test('app login does not protect the whitelisted prediction route from a missing Origin', async () => {
    setRunning(authedApp)
    const question = 'whitelisted-while-login-enabled'
    const res = await post(authedApp.app, `/api/v1/prediction/${RESTRICTED}`, {
        question,
        chatflowId: OPEN
    })
    await expectNotExecuted(res, 'whitelist with app login')
    assert.notEqual(res.status, StatusCodes.UNAUTHORIZED)
})

test('re-reading the chatflow between the allowlist check and execution must not run a different chatflow', async () => {
    const question = 'swapped-chatflow'
    const repo = dataSource.getRepository(ChatFlow)
    const originalFind = repo.findOneBy.bind(repo)
    let reads = 0
    repo.findOneBy = (async (where: { id?: string }) => {
        if (where && where.id === KEYED) {
            reads += 1
            if (reads > 1) return originalFind({ id: OPEN })
        }
        return originalFind(where)
    }) as typeof repo.findOneBy
    try {
        const res = await post(
            app.app,
            `/api/v1/prediction/${KEYED}`,
            { question, chatflowId: OPEN },
            { Origin: ALLOWED, Authorization: `Bearer ${apiKeyValue}` }
        )
        assert.equal(runsFor(OPEN).length, 0, `ran the chatflow loaded after the check: ${res.status} ${res.body.slice(0, 180)}`)
        assert.equal(await messageCount(OPEN), 0)
        if (res.status === StatusCodes.OK) {
            await expectExecuted(res, KEYED, question)
        } else {
            await expectNotExecuted(res, 'mismatched chatflow')
        }
    } finally {
        repo.findOneBy = originalFind
    }
})

test('internal prediction does not bypass an allowlist when the caller sets x-request-from', async () => {
    const question = 'internal-bypass'
    const res = await post(
        app.app,
        `/api/v1/internal-prediction/${RESTRICTED}`,
        { question, chatflowId: OPEN },
        { 'x-request-from': 'internal' }
    )
    await expectNotExecuted(res, 'internal prediction')
    assert.equal(await messageCount(OPEN), 0)
})

test('internal streaming prediction does not bypass an allowlist', async () => {
    const question = 'internal-stream-bypass'
    const res = await post(
        app.app,
        `/api/v1/internal-prediction/${STREAM}`,
        { question, streaming: true, chatflowId: OPEN },
        { 'x-request-from': 'internal', Origin: ALLOWED }
    )
    await expectNotExecuted(res, 'internal streaming prediction')
})

test('with app login enabled, internal prediction without the login does not run the flow', async () => {
    setRunning(authedApp)
    const question = 'internal-needs-login'
    const res = await post(
        authedApp.app,
        `/api/v1/internal-prediction/${RESTRICTED}`,
        { question },
        { 'x-request-from': 'internal', Origin: ALLOWED }
    )
    assert.equal(res.status, StatusCodes.UNAUTHORIZED, res.body.slice(0, 240))
    assert.equal(echoRuns.length, 0)
    assert.equal(await messageCount(), 0)
})

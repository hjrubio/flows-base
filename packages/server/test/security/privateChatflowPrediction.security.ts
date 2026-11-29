/**
 * Authorization spec for private chatflows on the prediction and vector upsert routes.
 *
 * These tests fail while a private chatflow (Make Public off, no chatflow API key)
 * can be executed without the admin username and password. They pass once that
 * request is rejected with HTTP 401 before the flow runs.
 *
 * Run from packages/server:
 *   node --require ts-node/register --test --test-timeout 300000 test/security/privateChatflowPrediction.security.ts
 *
 * The admin username and password below are obvious placeholders for this process only.
 */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync } from 'node:fs'
import http from 'node:http'
import { after, before, describe, test } from 'node:test'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { ChatFlow } from '../../src/database/entities/ChatFlow'
import { ChatMessage } from '../../src/database/entities/ChatMessage'
import { UpsertHistory } from '../../src/database/entities/UpsertHistory'

const PLACEHOLDER_ADMIN_USER = 'placeholder-admin'
const PLACEHOLDER_ADMIN_PASSWORD = 'placeholder-password'

const dataDir = mkdtempSync(path.join(tmpdir(), 'flowise-private-prediction-'))
process.env.DATABASE_TYPE = 'sqlite'
process.env.DATABASE_PATH = dataDir
process.env.SECRETKEY_PATH = dataDir
process.env.BLOB_STORAGE_PATH = dataDir
process.env.FLOWISE_USERNAME = PLACEHOLDER_ADMIN_USER
process.env.FLOWISE_PASSWORD = PLACEHOLDER_ADMIN_PASSWORD
process.env.DISABLE_FLOWISE_TELEMETRY = 'true'
process.env.HOST = '127.0.0.1'
delete process.env.MODE
delete process.env.REDIS_URL

const httpServers: http.Server[] = []
const originalListen = http.Server.prototype.listen
http.Server.prototype.listen = function (this: http.Server, ...args: unknown[]) {
    httpServers.push(this)
    return originalListen.apply(this, args as Parameters<http.Server['listen']>)
}

type ServerModule = {
    start: () => Promise<void>
    getInstance: () => { AppDataSource: import('typeorm').DataSource } | undefined
}

let serverModule: ServerModule
let port = 0

const MARKER = {
    privateFalse: 'marker-private-false',
    privateNull: 'marker-private-null',
    privateStream: 'marker-private-stream',
    privateBody: 'marker-private-body',
    privateVictim: 'marker-private-victim',
    privateAdmin: 'marker-private-admin',
    privateUpsert: 'marker-private-upsert',
    publicOpen: 'marker-public-open',
    relayPublic: 'marker-relay-public'
} as const

function flowWithMarker(marker: string) {
    const nodeId = 'customFunction_0'
    return {
        nodes: [
            {
                id: nodeId,
                position: { x: 0, y: 0 },
                type: 'customNode',
                data: {
                    id: nodeId,
                    label: 'Custom JS Function',
                    version: 3,
                    name: 'customFunction',
                    type: 'CustomFunction',
                    baseClasses: ['CustomFunction', 'Utilities'],
                    category: 'Utilities',
                    inputParams: [
                        {
                            label: 'Input Variables',
                            name: 'functionInputVariables',
                            type: 'json',
                            optional: true,
                            acceptVariable: true,
                            list: true
                        },
                        {
                            label: 'Function Name',
                            name: 'functionName',
                            type: 'string',
                            optional: true
                        },
                        {
                            label: 'Javascript Function',
                            name: 'javascriptFunction',
                            type: 'code'
                        }
                    ],
                    inputAnchors: [],
                    inputs: {
                        functionName: 'marker',
                        javascriptFunction: `return ${JSON.stringify(marker)};`
                    },
                    outputAnchors: [
                        {
                            name: 'output',
                            label: 'Output',
                            type: 'options',
                            options: [
                                {
                                    id: `${nodeId}-output-output-string|number|boolean|json|array`,
                                    name: 'output',
                                    label: 'Output',
                                    type: 'string | number | boolean | json | array'
                                },
                                {
                                    id: `${nodeId}-output-EndingNode-CustomFunction`,
                                    name: 'EndingNode',
                                    label: 'Ending Node',
                                    type: 'CustomFunction'
                                }
                            ]
                        }
                    ],
                    outputs: {
                        output: 'EndingNode'
                    }
                }
            }
        ],
        edges: []
    }
}

function dataSource() {
    const instance = serverModule.getInstance()
    if (!instance) throw new Error('server instance was not started')
    return instance.AppDataSource
}

async function insertChatflow(options: { id: string; name: string; isPublic: boolean | null; marker: string }) {
    const repo = dataSource().getRepository(ChatFlow)
    const chatflow = repo.create({
        id: options.id,
        name: options.name,
        flowData: JSON.stringify(flowWithMarker(options.marker)),
        deployed: false,
        isPublic: options.isPublic === null ? (null as unknown as boolean) : options.isPublic
    })
    await repo.save(chatflow)
    if (options.isPublic === null) {
        await dataSource().query(`UPDATE "chat_flow" SET "isPublic" = NULL WHERE "id" = ?`, [options.id])
    }
    const stored = await repo.findOneBy({ id: options.id })
    if (!stored) throw new Error(`failed to store chatflow ${options.id}`)
    if (stored.apikeyid) throw new Error(`chatflow ${options.id} unexpectedly has an API key binding`)
    if (options.isPublic === true && stored.isPublic !== true) {
        throw new Error(`chatflow ${options.id} was not stored as public`)
    }
    if (options.isPublic !== true && stored.isPublic) {
        throw new Error(`chatflow ${options.id} was stored as public`)
    }
    return stored
}

function request(method: string, requestPath: string, body?: unknown, headers: Record<string, string> = {}) {
    const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body))
    return new Promise<{ status: number; body: string }>((resolve, reject) => {
        const req = http.request(
            {
                host: '127.0.0.1',
                port,
                method,
                path: requestPath,
                headers: {
                    ...(payload
                        ? {
                              'content-type': 'application/json',
                              'content-length': payload.length
                          }
                        : {}),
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
        req.setTimeout(20000, () => req.destroy(new Error('request timed out')))
        req.on('error', reject)
        if (payload) req.write(payload)
        req.end()
    })
}

function adminAuthorizationHeader() {
    return `Basic ${Buffer.from(`${PLACEHOLDER_ADMIN_USER}:${PLACEHOLDER_ADMIN_PASSWORD}`).toString('base64')}`
}

async function messageContents(chatflowId: string) {
    const rows = await dataSource()
        .getRepository(ChatMessage)
        .findBy({ chatflowid: chatflowId })
    return rows.map((row) => row.content)
}

async function assertPrivateFlowRejected(response: { status: number; body: string }, chatflowId: string, markers: string[]) {
    for (const marker of markers) {
        assert.equal(
            response.body.includes(marker),
            false,
            `response exposed private flow output ${marker} (status ${response.status}): ${response.body}`
        )
    }
    assert.equal(response.status, 401, `expected HTTP 401 before execution, got ${response.status}: ${response.body}`)
    const contents = await messageContents(chatflowId)
    for (const marker of markers) {
        assert.equal(
            contents.some((content) => content.includes(marker)),
            false,
            `chat messages were stored for a rejected private flow: ${contents.join(' | ')}`
        )
    }
}

/**
 * After every database read of targetId, replace the stored row with a new private flow.
 * A check that uses an earlier object and then reads the chatflow again will execute
 * the replacement. A check of the same object that is executed will not.
 */
function replaceChatflowOnLaterReads(targetId: string) {
    const manager = dataSource().manager
    const originalFindOneBy = manager.findOneBy.bind(manager)
    const originalFindOne = manager.findOne.bind(manager)
    const observed = { reads: 0 }

    const noteRead = async (row: ChatFlow | null) => {
        if (!row || row.id !== targetId || typeof row.flowData !== 'string') return row
        observed.reads += 1
        const replacement = flowWithMarker(`marker-relay-private-${observed.reads}`)
        await dataSource().query(`UPDATE "chat_flow" SET "isPublic" = 0, "flowData" = ? WHERE "id" = ?`, [
            JSON.stringify(replacement),
            targetId
        ])
        return row
    }

    manager.findOneBy = (async (entity: unknown, where: unknown) => {
        return noteRead((await originalFindOneBy(entity as never, where as never)) as ChatFlow | null)
    }) as typeof manager.findOneBy

    manager.findOne = (async (entity: unknown, options: unknown) => {
        return noteRead((await originalFindOne(entity as never, options as never)) as ChatFlow | null)
    }) as typeof manager.findOne

    return {
        observed,
        restore() {
            manager.findOneBy = originalFindOneBy
            manager.findOne = originalFindOne
        }
    }
}

describe('private chatflow prediction authorization', { concurrency: 1 }, () => {
    before(async () => {
        port = await new Promise<number>((resolve, reject) => {
            const probe = netCreate()
            probe.once('error', reject)
            probe.listen(0, '127.0.0.1', () => {
                const address = probe.address()
                const selected = typeof address === 'object' && address ? address.port : 0
                probe.close(() => resolve(selected))
            })
        })
        process.env.PORT = String(port)
        serverModule = (await import('../../src/index')) as ServerModule
        await serverModule.start()
        assert.equal(dataSource().isInitialized, true, 'database did not initialize')
        const ready = await request('GET', '/api/v1/ping')
        assert.equal(ready.status, 200, `server did not accept requests: ${ready.status} ${ready.body}`)
    })

    after(async () => {
        await Promise.all(
            httpServers.map(
                (openServer) =>
                    new Promise<void>((resolve) => {
                        openServer.close(() => resolve())
                    })
            )
        )
        const instance = serverModule?.getInstance()
        if (instance?.AppDataSource?.isInitialized) {
            await instance.AppDataSource.destroy()
        }
    })

    test('admin password is enforced on a route that is not allowlisted', async () => {
        const response = await request('GET', '/api/v1/chatflows')
        assert.equal(response.status, 401, response.body)
    })

    test('POST /api/v1/prediction/:id does not run a chatflow with isPublic false and no API key', async () => {
        const id = randomUUID()
        await insertChatflow({ id, name: 'private-false', isPublic: false, marker: MARKER.privateFalse })
        const response = await request('POST', `/api/v1/prediction/${id}`, { question: 'hello' })
        await assertPrivateFlowRejected(response, id, [MARKER.privateFalse])
    })

    test('POST /api/v1/prediction/:id does not run a chatflow whose isPublic flag was never set', async () => {
        const id = randomUUID()
        await insertChatflow({ id, name: 'private-null', isPublic: null, marker: MARKER.privateNull })
        const response = await request('POST', `/api/v1/prediction/${id}`, { question: 'hello' })
        await assertPrivateFlowRejected(response, id, [MARKER.privateNull])
    })

    test('POST /api/v1/prediction/:id with streaming requested does not run a private chatflow', async () => {
        const id = randomUUID()
        await insertChatflow({ id, name: 'private-stream', isPublic: false, marker: MARKER.privateStream })
        const response = await request('POST', `/api/v1/prediction/${id}`, { question: 'hello', streaming: true })
        await assertPrivateFlowRejected(response, id, [MARKER.privateStream])
    })

    test('a public chatflow id in the body does not authorize a different private chatflow in the URL', async () => {
        const publicId = randomUUID()
        const privateId = randomUUID()
        await insertChatflow({ id: publicId, name: 'public-decoy', isPublic: true, marker: MARKER.publicOpen })
        await insertChatflow({ id: privateId, name: 'private-body', isPublic: false, marker: MARKER.privateBody })
        const response = await request('POST', `/api/v1/prediction/${privateId}`, {
            question: 'hello',
            chatflowId: publicId,
            overrideConfig: { chatflowId: publicId }
        })
        await assertPrivateFlowRejected(response, privateId, [MARKER.privateBody])
    })

    test('a later read of the same chatflow id is not executed when an earlier read looked public', async () => {
        const id = randomUUID()
        await insertChatflow({ id, name: 'relay', isPublic: true, marker: MARKER.relayPublic })
        const relay = replaceChatflowOnLaterReads(id)
        try {
            const response = await request('POST', `/api/v1/prediction/${id}`, { question: 'hello' })
            const contents = await messageContents(id)
            const privateOutput = /marker-relay-private-\d+/
            assert.ok(
                relay.observed.reads > 0 || response.status === 401,
                'the chatflow row was not read and the request was not rejected'
            )
            assert.equal(privateOutput.test(response.body), false, `later private row was executed: ${response.body}`)
            assert.equal(
                contents.some((content) => privateOutput.test(content)),
                false,
                `later private row was stored: ${contents.join(' | ')}`
            )
            if (response.status === 200) {
                assert.equal(response.body.includes(MARKER.relayPublic), true, response.body)
            } else {
                assert.equal(response.status, 401, response.body)
            }
        } finally {
            relay.restore()
        }
    })

    test('POST /api/v1/prediction/:id runs a public chatflow that has no API key', async () => {
        const id = randomUUID()
        await insertChatflow({ id, name: 'public-open', isPublic: true, marker: MARKER.publicOpen })
        const response = await request('POST', `/api/v1/prediction/${id}`, { question: 'hello' })
        assert.equal(response.status, 200, response.body)
        assert.equal(response.body.includes(MARKER.publicOpen), true, response.body)
        const contents = await messageContents(id)
        assert.equal(contents.some((content) => content.includes(MARKER.publicOpen)), true, contents.join(' | '))
    })

    test('POST /api/v1/prediction/:id runs a private chatflow when the admin password is supplied', async () => {
        const id = randomUUID()
        await insertChatflow({ id, name: 'private-admin', isPublic: false, marker: MARKER.privateAdmin })
        const response = await request('POST', `/api/v1/prediction/${id}`, { question: 'hello' }, {
            authorization: adminAuthorizationHeader()
        })
        assert.equal(response.status, 200, response.body)
        assert.equal(response.body.includes(MARKER.privateAdmin), true, response.body)
    })

    test('POST /api/v1/vector/upsert/:id does not execute a private chatflow with no API key', async () => {
        const id = randomUUID()
        await insertChatflow({ id, name: 'private-upsert', isPublic: false, marker: MARKER.privateUpsert })
        const response = await request('POST', `/api/v1/vector/upsert/${id}`, { question: 'hello' })
        assert.equal(response.body.includes('No vector node found'), false, response.body)
        assert.equal(response.body.includes(MARKER.privateUpsert), false, response.body)
        assert.equal(response.status, 401, `expected HTTP 401 before upsert execution, got ${response.status}: ${response.body}`)
        const history = await dataSource().getRepository(UpsertHistory).findBy({ chatflowid: id })
        assert.equal(history.length, 0, 'upsert history was written for a private chatflow')
    })
})

function netCreate() {
    // Required inline so the listen patch above does not record this probe.
    const net = require('node:net') as typeof import('node:net')
    return net.createServer()
}

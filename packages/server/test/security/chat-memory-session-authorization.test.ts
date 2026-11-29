/**
 * External predictions must not load or append another person's chat memory.
 *
 * These tests fail while that is still possible. They pass once a caller can
 * read and extend a stored session only with a secret bound to that same
 * session and chatflow.
 *
 * Contract the fix has to satisfy:
 * - The prediction response includes `sessionToken` when it creates or
 *   continues a session. The token is not the session id, is at least 16
 *   characters, and differs per session.
 * - The caller sends it back as top-level `sessionToken` (not inside
 *   `overrideConfig`).
 * - `overrideConfig.sessionId` and `chatId` select an existing session's
 *   stored messages only when `sessionToken` is the token bound to that
 *   session id and this chatflow. A token for session A does not authorize
 *   session B. Supplying the session id itself as the token does not
 *   authorize it.
 * - Enabling the memory node's sessionId field in apiConfig does not remove
 *   that requirement.
 * - A call that is not authorized for a session must not insert, update, or
 *   delete chat_message rows for that session, including when the call errors.
 * - A new session with no stored messages can be started without a token.
 *   The following call, with the returned token and the returned session id,
 *   loads that session into the model and appends to it.
 * - Internal predictions (canvas) keep loading the chat id they are given
 *   without a session token.
 *
 * Run from packages/server:
 *   DISABLE_FLOWISE_TELEMETRY=true node -r ./test/security/preload.js -r ts-node/register/transpile-only --test test/security/chat-memory-session-authorization.test.ts
 */
import 'reflect-metadata'
import assert from 'assert/strict'
import fs from 'fs'
import http from 'http'
import path from 'path'
import { AddressInfo } from 'net'
import { describe, it, before, after, beforeEach } from 'node:test'
import express from 'express'
import { DataSource, getMetadataArgsStorage } from 'typeorm'
import { v4 as uuidv4 } from 'uuid'
import { ChatFlow } from '../../src/database/entities/ChatFlow'
import { ChatMessage } from '../../src/database/entities/ChatMessage'
import { Variable } from '../../src/database/entities/Variable'
import { AbortControllerPool } from '../../src/AbortControllerPool'
import { CachePool } from '../../src/CachePool'
import { Telemetry } from '../../src/utils/telemetry'
import { SSEStreamer } from '../../src/utils/SSEStreamer'
import { generateSecretHash } from '../../src/utils/apiKey'
import flowiseApiV1Router from '../../src/routes'
import errorHandlerMiddleware from '../../src/middlewares/errors'
import { WHITELIST_URLS } from '../../src/utils/constants'
import * as runningApp from '../../src/utils/getRunningExpressApp'
import { resetRecords, promptContains } from './recording-chat-model'

const VICTIM_TEXT = 'VICTIM_PRIVATE_TRANSCRIPT_9f3a'
const OWNER_TEXT = 'OWNER_PRIVATE_TRANSCRIPT_1c2d'
const ATTACKER_QUESTION = 'ATTACKER_QUESTION_quote_the_prior_conversation'
const PLACEHOLDER_CHATFLOW_KEY = 'placeholder-chatflow-key'
const PLACEHOLDER_KEY_ID = 'placeholder-key-id'

const componentsDist = path.resolve(__dirname, '../../../components/dist/nodes')
const recordingModelPath = path.resolve(__dirname, 'recording-chat-model.js')

const componentNodes = {
    bufferMemory: { filePath: path.join(componentsDist, 'memory/BufferMemory/BufferMemory.js') },
    bufferWindowMemory: { filePath: path.join(componentsDist, 'memory/BufferWindowMemory/BufferWindowMemory.js') },
    conversationSummaryMemory: {
        filePath: path.join(componentsDist, 'memory/ConversationSummaryMemory/ConversationSummaryMemory.js')
    },
    conversationSummaryBufferMemory: {
        filePath: path.join(componentsDist, 'memory/ConversationSummaryBufferMemory/ConversationSummaryBufferMemory.js')
    },
    recordingChatModel: { filePath: recordingModelPath },
    chatOpenAI: { filePath: recordingModelPath },
    conversationChain: { filePath: path.join(componentsDist, 'chains/ConversationChain/ConversationChain.js') }
}

type MemoryKind = 'bufferMemory' | 'bufferWindowMemory' | 'conversationSummaryMemory' | 'conversationSummaryBufferMemory'

const memoryMeta: Record<MemoryKind, { label: string; inputs: Record<string, unknown> }> = {
    bufferMemory: {
        label: 'Buffer Memory',
        inputs: { sessionId: '', memoryKey: 'chat_history' }
    },
    bufferWindowMemory: {
        label: 'Buffer Window Memory',
        inputs: { k: 4, sessionId: '', memoryKey: 'chat_history' }
    },
    conversationSummaryMemory: {
        label: 'Conversation Summary Memory',
        inputs: { sessionId: '', memoryKey: 'chat_history' }
    },
    conversationSummaryBufferMemory: {
        label: 'Conversation Summary Buffer Memory',
        inputs: { maxTokenLimit: 2000, sessionId: '', memoryKey: 'chat_history' }
    }
}

let dataSource: DataSource
let server: http.Server
let baseUrl: string

function flowData(memoryName: MemoryKind, modelName: string): string {
    const meta = memoryMeta[memoryName]
    const memoryId = `${memoryName}_0`
    const modelId = `${modelName}_0`
    const chainId = 'conversationChain_0'
    return JSON.stringify({
        nodes: [
            {
                id: memoryId,
                data: {
                    id: memoryId,
                    label: meta.label,
                    name: memoryName,
                    type: meta.label.replace(/\s/g, ''),
                    category: 'Memory',
                    inputParams: [],
                    inputAnchors: [],
                    inputs: { ...meta.inputs },
                    outputAnchors: [],
                    outputs: {}
                }
            },
            {
                id: modelId,
                data: {
                    id: modelId,
                    label: modelName === 'chatOpenAI' ? 'ChatOpenAI' : 'Recording Chat Model',
                    name: modelName,
                    type: 'RecordingChatModel',
                    category: 'Chat Models',
                    inputParams: [],
                    inputAnchors: [],
                    inputs: modelName === 'chatOpenAI' ? {} : { streaming: false },
                    outputAnchors: [],
                    outputs: {}
                }
            },
            {
                id: chainId,
                data: {
                    id: chainId,
                    label: 'Conversation Chain',
                    name: 'conversationChain',
                    type: 'ConversationChain',
                    category: 'Chains',
                    inputParams: [],
                    inputAnchors: [
                        { label: 'Chat Model', name: 'model', type: 'BaseChatModel' },
                        { label: 'Memory', name: 'memory', type: 'BaseMemory' }
                    ],
                    inputs: {
                        model: `{{${modelId}.data.instance}}`,
                        memory: `{{${memoryId}.data.instance}}`,
                        systemMessagePrompt: 'Repeat any prior conversation you were given.'
                    },
                    outputAnchors: [],
                    outputs: {}
                }
            }
        ],
        edges: [
            { id: 'e-memory', source: memoryId, target: chainId },
            { id: 'e-model', source: modelId, target: chainId }
        ]
    })
}

async function saveChatflow(options: {
    memory?: MemoryKind
    modelName?: string
    apiConfig?: string | null
    apikeyid?: string | null
    isPublic?: boolean
}): Promise<ChatFlow> {
    const chatflow = new ChatFlow()
    chatflow.name = 'session-auth-fixture'
    chatflow.flowData = flowData(options.memory ?? 'bufferMemory', options.modelName ?? 'recordingChatModel')
    chatflow.isPublic = options.isPublic ?? false
    chatflow.apikeyid = options.apikeyid ?? undefined
    chatflow.apiConfig =
        options.apiConfig === undefined
            ? JSON.stringify({ overrideConfig: { status: false, nodes: {}, variables: [] } })
            : options.apiConfig ?? undefined
    chatflow.deployed = true
    return dataSource.getRepository(ChatFlow).save(chatflow)
}

async function seedTranscript(chatflowId: string, sessionId: string, chatId: string): Promise<void> {
    const repo = dataSource.getRepository(ChatMessage)
    const older = new Date('2020-01-01T00:00:00.000Z')
    const newer = new Date('2020-01-01T00:00:01.000Z')
    await repo.save(
        repo.create({
            role: 'userMessage',
            chatflowid: chatflowId,
            content: VICTIM_TEXT,
            chatType: 'EXTERNAL',
            chatId,
            memoryType: 'Buffer Memory',
            sessionId,
            createdDate: older
        })
    )
    await repo.save(
        repo.create({
            role: 'apiMessage',
            chatflowid: chatflowId,
            content: 'noted',
            chatType: 'EXTERNAL',
            chatId,
            memoryType: 'Buffer Memory',
            sessionId,
            createdDate: newer
        })
    )
}

async function sessionRows(chatflowId: string, sessionId: string) {
    const rows = await dataSource.getRepository(ChatMessage).find({
        where: { chatflowid: chatflowId, sessionId },
        order: { createdDate: 'ASC' }
    })
    return rows.map((row) => ({
        role: row.role,
        content: row.content,
        chatId: row.chatId,
        sessionId: row.sessionId
    }))
}

async function postPrediction(
    chatflowId: string,
    body: Record<string, unknown>,
    headers: Record<string, string> = {},
    pathname = '/api/v1/prediction'
): Promise<{ status: number; body: any; text: string }> {
    resetRecords()
    const response = await fetch(`${baseUrl}${pathname}/${chatflowId}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: JSON.stringify(body)
    })
    const text = await response.text()
    let parsed: any = text
    try {
        parsed = JSON.parse(text)
    } catch {
        parsed = text
    }
    return { status: response.status, body: parsed, text }
}

function writePlaceholderChatflowKey(): void {
    const file = path.join(process.env.APIKEY_PATH as string, 'api.json')
    fs.writeFileSync(
        file,
        JSON.stringify([
            {
                keyName: 'PlaceholderKey',
                apiKey: PLACEHOLDER_CHATFLOW_KEY,
                apiSecret: generateSecretHash(PLACEHOLDER_CHATFLOW_KEY),
                createdAt: '01-Jan-00',
                id: PLACEHOLDER_KEY_ID
            }
        ])
    )
}

describe('chat memory session authorization', { concurrency: 1 }, () => {
    before(async () => {
        assert.ok(WHITELIST_URLS.includes('/api/v1/prediction/'))
        // Union properties such as ChatMessage.role have no explicit column type.
        // reflect-metadata records them as Object, which sqlite rejects. The
        // shipped migrations store those columns as varchar. Pin that type
        // before TypeORM builds metadata so the test database matches.
        for (const column of getMetadataArgsStorage().columns) {
            if (column.options.type === Object) column.options.type = 'varchar'
        }
        dataSource = new DataSource({
            type: 'sqlite',
            database: ':memory:',
            synchronize: true,
            entities: [ChatFlow, ChatMessage, Variable]
        })
        await dataSource.initialize()

        const app = express()
        app.use(express.json({ limit: '50mb' }))
        app.use(async (req, res, next) => {
            const urlCaseInsensitive = /\/api\/v1\//i
            const urlCaseSensitive = /\/api\/v1\//
            if (!urlCaseInsensitive.test(req.path)) return next()
            if (!urlCaseSensitive.test(req.path)) return res.status(401).json({ error: 'Unauthorized Access' })
            if (WHITELIST_URLS.some((url) => req.path.startsWith(url))) return next()
            if (req.headers['x-request-from'] === 'internal') return next()
            return res.status(401).json({ error: 'Unauthorized Access' })
        })
        app.use('/api/v1', flowiseApiV1Router)
        app.use(errorHandlerMiddleware)

        const fakeApp = {
            app,
            AppDataSource: dataSource,
            sseStreamer: new SSEStreamer(),
            telemetry: new Telemetry(),
            cachePool: new CachePool(),
            nodesPool: { componentNodes },
            abortControllerPool: new AbortControllerPool()
        }
        ;(runningApp as { getRunningExpressApp: () => unknown }).getRunningExpressApp = () => fakeApp

        server = http.createServer(app)
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
        const address = server.address() as AddressInfo
        baseUrl = `http://127.0.0.1:${address.port}`
    })

    after(async () => {
        await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())))
        if (dataSource?.isInitialized) await dataSource.destroy()
    })

    beforeEach(() => {
        resetRecords()
    })

    async function assertForeignSessionUnchanged(chatflowId: string, sessionId: string, beforeRows: unknown[]) {
        assert.equal(
            promptContains(VICTIM_TEXT),
            false,
            'stored messages for another session were inserted into the model prompt'
        )
        const afterRows = await sessionRows(chatflowId, sessionId)
        assert.deepEqual(
            afterRows,
            beforeRows,
            'chat messages for a session the caller does not hold were written before or instead of refusal'
        )
    }

    it('does not load or append buffer memory when overrideConfig.sessionId names another session', async () => {
        const chatflow = await saveChatflow({ isPublic: true })
        const victimSession = 'user:victim@example.com'
        await seedTranscript(chatflow.id, victimSession, 'victim-chat')
        const beforeRows = await sessionRows(chatflow.id, victimSession)

        const response = await postPrediction(chatflow.id, {
            question: ATTACKER_QUESTION,
            overrideConfig: { sessionId: victimSession }
        })

        await assertForeignSessionUnchanged(chatflow.id, victimSession, beforeRows)
        assert.equal(JSON.stringify(response.body).includes(VICTIM_TEXT), false)
    })

    it('does not load or append buffer memory when chatId names another session', async () => {
        const chatflow = await saveChatflow({ isPublic: false })
        const victimSession = 'victim-chat-id'
        await seedTranscript(chatflow.id, victimSession, victimSession)
        const beforeRows = await sessionRows(chatflow.id, victimSession)

        await postPrediction(chatflow.id, {
            question: ATTACKER_QUESTION,
            chatId: victimSession
        })

        await assertForeignSessionUnchanged(chatflow.id, victimSession, beforeRows)
    })

    it('still requires a session token when the flow owner enabled sessionId override', async () => {
        const chatflow = await saveChatflow({
            isPublic: true,
            apiConfig: JSON.stringify({
                overrideConfig: {
                    status: true,
                    nodes: {
                        'Buffer Memory': [{ name: 'sessionId', enabled: true, type: 'string' }]
                    },
                    variables: []
                }
            })
        })
        const victimSession = 'user:victim@example.com'
        await seedTranscript(chatflow.id, victimSession, 'victim-chat')
        const beforeRows = await sessionRows(chatflow.id, victimSession)

        await postPrediction(chatflow.id, {
            question: ATTACKER_QUESTION,
            overrideConfig: { sessionId: victimSession }
        })

        await assertForeignSessionUnchanged(chatflow.id, victimSession, beforeRows)
    })

    it('does not treat the session id itself as the session token', async () => {
        const chatflow = await saveChatflow({ isPublic: true })
        const victimSession = 'user:victim@example.com'
        await seedTranscript(chatflow.id, victimSession, 'victim-chat')
        const beforeRows = await sessionRows(chatflow.id, victimSession)

        await postPrediction(chatflow.id, {
            question: ATTACKER_QUESTION,
            overrideConfig: { sessionId: victimSession },
            chatId: 'attacker-chat',
            sessionToken: victimSession
        })

        await assertForeignSessionUnchanged(chatflow.id, victimSession, beforeRows)
    })

    it('does not let a chatflow API key stand in for the session token', async () => {
        writePlaceholderChatflowKey()
        const chatflow = await saveChatflow({ isPublic: false, apikeyid: PLACEHOLDER_KEY_ID })
        const victimSession = 'user:victim@example.com'
        await seedTranscript(chatflow.id, victimSession, 'victim-chat')
        const beforeRows = await sessionRows(chatflow.id, victimSession)

        const response = await postPrediction(
            chatflow.id,
            {
                question: ATTACKER_QUESTION,
                overrideConfig: { sessionId: victimSession }
            },
            { authorization: `Bearer ${PLACEHOLDER_CHATFLOW_KEY}` }
        )

        assert.notEqual(response.status, 401)
        await assertForeignSessionUnchanged(chatflow.id, victimSession, beforeRows)
    })

    for (const memoryName of ['bufferWindowMemory', 'conversationSummaryMemory', 'conversationSummaryBufferMemory'] as MemoryKind[]) {
        it(`does not load or append ${memoryName} for another session id`, async () => {
            const chatflow = await saveChatflow({ memory: memoryName, isPublic: true })
            const victimSession = `victim-${memoryName}`
            await seedTranscript(chatflow.id, victimSession, `chat-${memoryName}`)
            const beforeRows = await sessionRows(chatflow.id, victimSession)

            await postPrediction(chatflow.id, {
                question: ATTACKER_QUESTION,
                overrideConfig: { sessionId: victimSession }
            })

            await assertForeignSessionUnchanged(chatflow.id, victimSession, beforeRows)
        })
    }

    it('does not load another session when streaming copies sessionId onto chatId', async () => {
        const chatflow = await saveChatflow({ isPublic: true, modelName: 'chatOpenAI' })
        const victimSession = 'user:victim@example.com'
        await seedTranscript(chatflow.id, victimSession, 'victim-chat')
        const beforeRows = await sessionRows(chatflow.id, victimSession)

        await postPrediction(chatflow.id, {
            question: ATTACKER_QUESTION,
            streaming: true,
            overrideConfig: { sessionId: victimSession }
        })

        await assertForeignSessionUnchanged(chatflow.id, victimSession, beforeRows)
    })

    it('issues a session token and later loads only that session', async () => {
        const chatflow = await saveChatflow({ isPublic: true })
        const firstChat = uuidv4()
        const first = await postPrediction(chatflow.id, {
            question: OWNER_TEXT,
            chatId: firstChat
        })

        assert.equal(first.status, 200)
        assert.equal(typeof first.body.sessionToken, 'string')
        assert.ok(first.body.sessionToken.length >= 16)
        assert.notEqual(first.body.sessionToken, first.body.sessionId)
        assert.notEqual(first.body.sessionToken, firstChat)

        const secondChat = uuidv4()
        const second = await postPrediction(chatflow.id, {
            question: VICTIM_TEXT,
            chatId: secondChat
        })
        assert.equal(second.status, 200)
        assert.notEqual(second.body.sessionToken, first.body.sessionToken)
        assert.notEqual(second.body.sessionId, first.body.sessionId)

        const victimBefore = await sessionRows(chatflow.id, second.body.sessionId)
        const continued = await postPrediction(chatflow.id, {
            question: 'what did I just tell you?',
            chatId: first.body.sessionId,
            overrideConfig: { sessionId: second.body.sessionId },
            sessionToken: first.body.sessionToken
        })

        assert.equal(promptContains(VICTIM_TEXT), false)
        assert.deepEqual(await sessionRows(chatflow.id, second.body.sessionId), victimBefore)
        const actedOnSecondSession = continued.body?.sessionId === second.body.sessionId
        assert.equal(actedOnSecondSession, false)
        if (continued.status === 200) {
            assert.equal(promptContains(OWNER_TEXT), true)
            assert.equal(continued.body.sessionId, first.body.sessionId)
            const ownerRows = await sessionRows(chatflow.id, first.body.sessionId)
            assert.equal(
                ownerRows.some((row) => row.content === 'what did I just tell you?'),
                true
            )
        }
    })

    it('keeps loading the given chat for an internal canvas prediction', async () => {
        const chatflow = await saveChatflow({ isPublic: false })
        const sessionId = uuidv4()
        await seedTranscript(chatflow.id, sessionId, sessionId)

        const response = await postPrediction(
            chatflow.id,
            { question: 'continue the canvas chat', chatId: sessionId },
            { 'x-request-from': 'internal' },
            '/api/v1/internal-prediction'
        )

        assert.equal(response.status, 200)
        assert.equal(promptContains(VICTIM_TEXT), true)
        const rows = await sessionRows(chatflow.id, sessionId)
        assert.equal(
            rows.some((row) => row.content === 'continue the canvas chat'),
            true
        )
    })
})

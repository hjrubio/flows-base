/**
 * Spec for the public chatbot read API.
 *
 * These tests fail while a published chatflow's database row is returned
 * unchanged to an unauthenticated caller. They pass once that response is
 * limited to the fields the public page needs (id, type, and the theme portion
 * of chatbot configuration) and post-processing source is removed from both
 * public chatflow reads.
 *
 * Run from packages/server after `pnpm install` at the repository root:
 *   npx --yes typescript@5.8.3 -p test/tsconfig.public-chatflow-exposure.json --pretty false
 *   node -r ./test/preload-flowise-components-stub.cjs --test .tmp-public-chatflow-exposure/test/public-chatflow-data-exposure.test.js
 */
import assert from 'node:assert/strict'
import http from 'node:http'
import { after, before, describe, it } from 'node:test'
import { DataSource } from 'typeorm'
import { ChatFlow } from '../src/database/entities/ChatFlow'
import * as Server from '../src/index'
import { getRunningExpressApp } from '../src/utils/getRunningExpressApp'

const PUBLIC_ID = '11111111-1111-4111-8111-111111111111'
const PRIVATE_ID = '22222222-2222-4222-8222-222222222222'
const WELCOME_MESSAGE = 'placeholder-welcome-message'

const NODE_PASSWORD = 'placeholder-node-password'
const DATABASE_URL = 'placeholder-database-url'
const CREDENTIAL_ID = 'placeholder-credential-id'
const SYSTEM_PROMPT = 'placeholder-system-prompt'
const CUSTOM_JS = 'placeholder-custom-js'
const INTERNAL_HOST = 'http://placeholder-internal-host.example/v1'
const ANALYTIC_CREDENTIAL_ID = 'placeholder-analytic-credential-id'
const STT_CREDENTIAL_ID = 'placeholder-stt-credential-id'
const POST_PROCESSING = 'placeholder-post-processing'
const API_CONFIG_MARKER = 'placeholder-api-config-marker'
const FOLLOW_UP_PROMPT = 'placeholder-follow-up-prompt'

const SENSITIVE_MARKERS = [
    NODE_PASSWORD,
    DATABASE_URL,
    CREDENTIAL_ID,
    SYSTEM_PROMPT,
    CUSTOM_JS,
    INTERNAL_HOST,
    ANALYTIC_CREDENTIAL_ID,
    STT_CREDENTIAL_ID,
    POST_PROCESSING,
    API_CONFIG_MARKER,
    FOLLOW_UP_PROMPT
]

const FORBIDDEN_COLUMNS = ['flowData', 'apiConfig', 'analytic', 'speechToText', 'followUpPrompts'] as const

const flowData = JSON.stringify({
    nodes: [
        {
            id: 's3File_0',
            data: {
                name: 's3File',
                category: 'Document Loaders',
                inputs: {
                    unstructuredAPIUrl: INTERNAL_HOST,
                    unstructuredAPIKey: NODE_PASSWORD,
                    bucketName: DATABASE_URL
                },
                inputParams: [
                    { name: 'unstructuredAPIUrl', type: 'string' },
                    { name: 'unstructuredAPIKey', type: 'password' },
                    { name: 'bucketName', type: 'string' }
                ]
            }
        },
        {
            id: 'chatPromptTemplate_0',
            data: {
                name: 'chatPromptTemplate',
                inputs: {
                    systemMessagePrompt: SYSTEM_PROMPT
                }
            }
        },
        {
            id: 'customFunction_0',
            data: {
                name: 'customFunction',
                inputs: {
                    javascriptFunction: `function run() { return '${CUSTOM_JS}' }`
                }
            }
        },
        {
            id: 'chatOpenAI_0',
            data: {
                name: 'chatOpenAI',
                credential: CREDENTIAL_ID,
                inputs: {}
            }
        }
    ],
    edges: []
})

const chatbotConfig = JSON.stringify({
    welcomeMessage: WELCOME_MESSAGE,
    backgroundColor: '#ffffff',
    postProcessing: {
        enabled: true,
        customFunction: JSON.stringify(`function moderate(output) { return '${POST_PROCESSING}' }`)
    }
})

const apiConfig = JSON.stringify({
    overrideConfig: {
        status: true,
        nodes: { chatOpenAI_0: [API_CONFIG_MARKER] }
    }
})

const analytic = JSON.stringify({
    langfuse: { status: true, credentialId: ANALYTIC_CREDENTIAL_ID }
})

const speechToText = JSON.stringify({
    openAIWhisper: { status: true, credentialId: STT_CREDENTIAL_ID }
})

const followUpPrompts = JSON.stringify({ prompt: FOLLOW_UP_PROMPT })

let dataSource: DataSource
let basicAuthServer: http.Server
let apiKeyServer: http.Server
let basicAuthPort: number
let apiKeyPort: number

function bindRunningApp(app: Server.App): void {
    ;(Server as { getInstance: () => Server.App | undefined }).getInstance = () => app
    app.nodesPool = { componentNodes: {}, componentCredentials: {} } as Server.App['nodesPool']
    app.telemetry = { flush: async () => undefined } as unknown as Server.App['telemetry']
    app.AppDataSource = dataSource
    if (getRunningExpressApp() !== app) {
        throw new Error('The public chatflow service would not see this App instance')
    }
}

async function listen(app: Server.App): Promise<{ server: http.Server; port: number }> {
    await app.config()
    const server = http.createServer(app.app)
    await new Promise<void>((resolve) => {
        server.listen(0, '127.0.0.1', () => resolve())
    })
    const address = server.address()
    if (address === null || typeof address === 'string') {
        throw new Error('Test server did not bind a TCP port')
    }
    return { server, port: address.port }
}

async function get(
    port: number,
    urlPath: string,
    headers: Record<string, string> = {}
): Promise<{ status: number; body: any; text: string }> {
    const response = await fetch(`http://127.0.0.1:${port}${urlPath}`, { headers })
    const text = await response.text()
    let body: unknown = text
    try {
        body = JSON.parse(text)
    } catch {
        body = text
    }
    return { status: response.status, body, text }
}

function assertNoSensitiveMarkers(text: string): void {
    for (const marker of SENSITIVE_MARKERS) {
        assert.equal(text.includes(marker), false, `response contained ${marker}`)
    }
}

function assertPublicChatflowProjection(body: any): void {
    assert.equal(body.id, PUBLIC_ID)
    assert.equal(body.type, 'CHATFLOW')
    for (const column of FORBIDDEN_COLUMNS) {
        assert.equal(body[column], undefined, `public chatflow response included ${column}`)
    }
    assert.notEqual(body.chatbotConfig, undefined)
    const config = typeof body.chatbotConfig === 'string' ? JSON.parse(body.chatbotConfig) : body.chatbotConfig
    assert.equal(config.welcomeMessage, WELCOME_MESSAGE)
    assert.equal(config.backgroundColor, '#ffffff')
    assert.equal(config.postProcessing, undefined)
    assertNoSensitiveMarkers(JSON.stringify(body))
}

async function seedChatflows(): Promise<void> {
    const repository = dataSource.getRepository(ChatFlow)
    await repository.save(
        repository.create({
            id: PUBLIC_ID,
            name: 'Published chatbot',
            flowData,
            isPublic: true,
            type: 'CHATFLOW',
            chatbotConfig,
            apiConfig,
            analytic,
            speechToText,
            followUpPrompts
        })
    )
    await repository.save(
        repository.create({
            id: PRIVATE_ID,
            name: 'Private chatbot',
            flowData,
            isPublic: false,
            type: 'CHATFLOW',
            chatbotConfig,
            apiConfig,
            analytic,
            speechToText,
            followUpPrompts
        })
    )
}

describe('public chatflow data exposure', () => {
    before(async () => {
        dataSource = new DataSource({
            type: 'sqlite',
            database: ':memory:',
            synchronize: true,
            entities: [ChatFlow]
        })
        await dataSource.initialize()
        await seedChatflows()

        process.env.FLOWISE_USERNAME = 'placeholder-user'
        process.env.FLOWISE_PASSWORD = 'placeholder-password'
        const basicAuthApp = new Server.App()
        bindRunningApp(basicAuthApp)
        const basic = await listen(basicAuthApp)
        basicAuthServer = basic.server
        basicAuthPort = basic.port

        delete process.env.FLOWISE_USERNAME
        delete process.env.FLOWISE_PASSWORD
        const apiKeyApp = new Server.App()
        bindRunningApp(apiKeyApp)
        const apiKey = await listen(apiKeyApp)
        apiKeyServer = apiKey.server
        apiKeyPort = apiKey.port
    })

    after(async () => {
        basicAuthServer.close()
        apiKeyServer.close()
        if (dataSource.isInitialized) await dataSource.destroy()
    })

    it('does not give an unauthenticated caller the published chatflow row when basic auth is enabled', async () => {
        const response = await get(basicAuthPort, `/api/v1/public-chatflows/${PUBLIC_ID}`)
        assert.equal(response.status, 200)
        assertPublicChatflowProjection(response.body)
    })

    it('does not give the published page the row when it only sends the internal request header', async () => {
        const response = await get(basicAuthPort, `/api/v1/public-chatflows/${PUBLIC_ID}`, {
            'x-request-from': 'internal'
        })
        assert.equal(response.status, 200)
        assertPublicChatflowProjection(response.body)
    })

    it('does not give an unauthenticated caller the published chatflow row when only API keys are required', async () => {
        const response = await get(apiKeyPort, `/api/v1/public-chatflows/${PUBLIC_ID}`)
        assert.equal(response.status, 200)
        assertPublicChatflowProjection(response.body)
    })

    it('keeps a private chatflow from the unauthenticated public route', async () => {
        const response = await get(basicAuthPort, `/api/v1/public-chatflows/${PRIVATE_ID}`)
        assert.equal(response.status, 401)
        assertNoSensitiveMarkers(response.text)
    })

    it('still requires authentication for the non-public chatflow route', async () => {
        const withBasicAuth = await get(basicAuthPort, `/api/v1/chatflows/${PUBLIC_ID}`)
        assert.equal(withBasicAuth.status, 401)
        assertNoSensitiveMarkers(withBasicAuth.text)

        const internalHeader = await get(basicAuthPort, `/api/v1/chatflows/${PUBLIC_ID}`, {
            'x-request-from': 'internal'
        })
        assert.equal(internalHeader.status, 401)
        assertNoSensitiveMarkers(internalHeader.text)

        const withApiKeys = await get(apiKeyPort, `/api/v1/chatflows/${PUBLIC_ID}`)
        assert.equal(withApiKeys.status, 401)
        assertNoSensitiveMarkers(withApiKeys.text)
    })

    it('does not return post-processing source from the public chatbot config of a published flow', async () => {
        const published = await get(basicAuthPort, `/api/v1/public-chatbotConfig/${PUBLIC_ID}`)
        assert.equal(published.status, 200)
        assert.equal(published.body.welcomeMessage, WELCOME_MESSAGE)
        assert.equal(published.body.postProcessing, undefined)
        assert.equal(published.body.flowData, undefined)
        assertNoSensitiveMarkers(JSON.stringify(published.body))
    })

    it('does not return post-processing source from the public chatbot config of an unpublished flow', async () => {
        const unpublished = await get(basicAuthPort, `/api/v1/public-chatbotConfig/${PRIVATE_ID}`)
        assert.equal(unpublished.text.includes(POST_PROCESSING), false, 'unpublished chatbot config contained post-processing source')
        assertNoSensitiveMarkers(unpublished.text)
        if (unpublished.status === 200) {
            assert.equal(unpublished.body.postProcessing, undefined)
        }
    })

    it('does not call into flowise-components while reading a public chatflow', async () => {
        const stub = require('flowise-components') as { __calls: string[] }
        const beforeCount = stub.__calls.length
        await get(basicAuthPort, `/api/v1/public-chatflows/${PUBLIC_ID}`)
        await get(basicAuthPort, `/api/v1/public-chatbotConfig/${PUBLIC_ID}`)
        assert.deepEqual(stub.__calls.slice(beforeCount), [])
    })
})

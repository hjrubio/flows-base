/**
 * Shared setup for the analytics override tests.
 * These tests describe the secure behavior. They fail while a public
 * prediction can point a saved tracing credential at a caller-chosen host.
 */
import http from 'http'
import http2 from 'http2'
import assert from 'node:assert/strict'
import type { Server } from 'http'
import type { Http2Server } from 'http2'

export const PLACEHOLDER_ENCRYPTION_KEY = 'placeholder-encryption-key'

export const TRACE_QUESTION = 'prediction-question-marker'
export const TRACE_PROMPT = 'prediction-prompt-marker'
export const TRACE_ANSWER = 'prediction-answer-marker'

export const PLACEHOLDER_LANGFUSE_PUBLIC = 'placeholder-langfuse-public'
export const PLACEHOLDER_LANGFUSE_SECRET = 'placeholder-langfuse-secret'
export const PLACEHOLDER_LUNARY_APP_ID = 'placeholder-lunary-app-id'
export const PLACEHOLDER_ARIZE_API_KEY = 'placeholder-arize-api-key'
export const PLACEHOLDER_ARIZE_SPACE_ID = 'placeholder-arize-space-id'
export const PLACEHOLDER_PHOENIX_API_KEY = 'placeholder-phoenix-api-key'

export function usePlaceholderEncryptionKey(): void {
    process.env.FLOWISE_SECRETKEY_OVERWRITE = PLACEHOLDER_ENCRYPTION_KEY
    delete process.env.SECRETKEY_STORAGE_TYPE
    delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT
    delete process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT
    delete process.env.OTEL_EXPORTER_OTLP_HEADERS
    delete process.env.OTEL_EXPORTER_OTLP_TRACES_HEADERS
    delete process.env.LANGFUSE_SECRET_KEY
    delete process.env.LANGFUSE_PUBLIC_KEY
    delete process.env.LANGFUSE_BASEURL
    delete process.env.LUNARY_PUBLIC_KEY
    delete process.env.LUNARY_APP_ID
    delete process.env.LUNARY_API_URL
}

export interface CapturedRequest {
    url: string
    headers: Record<string, string | string[] | undefined>
    body: Buffer
}

export interface CaptureServer {
    origin: string
    hits: CapturedRequest[]
    close: () => Promise<void>
}

export function listenHttp(): Promise<CaptureServer> {
    const hits: CapturedRequest[] = []
    const server = http.createServer((req, res) => {
        const chunks: Buffer[] = []
        req.on('data', (chunk) => chunks.push(Buffer.from(chunk)))
        req.on('end', () => {
            hits.push({
                url: req.url || '',
                headers: req.headers,
                body: Buffer.concat(chunks)
            })
            res.writeHead(200, { 'content-type': 'application/json' })
            res.end('{}')
        })
    })
    return listen(server, hits)
}

export function listenHttp2(): Promise<CaptureServer> {
    const hits: CapturedRequest[] = []
    const server = http2.createServer()
    server.on('stream', (stream, headers) => {
        const chunks: Buffer[] = []
        stream.on('data', (chunk) => chunks.push(Buffer.from(chunk)))
        stream.on('end', () => {
            hits.push({
                url: String(headers[':path'] || ''),
                headers: headers as CapturedRequest['headers'],
                body: Buffer.concat(chunks)
            })
            stream.respond({ ':status': 200 })
            stream.end()
        })
    })
    return listen(server, hits)
}

function listen(server: Server | Http2Server, hits: CapturedRequest[]): Promise<CaptureServer> {
    return new Promise((resolve, reject) => {
        server.once('error', reject)
        server.listen(0, '127.0.0.1', () => {
            const address = server.address()
            if (address == null || typeof address === 'string') {
                reject(new Error('capture server did not bind a TCP port'))
                return
            }
            resolve({
                origin: `http://127.0.0.1:${address.port}`,
                hits,
                close: () =>
                    new Promise((done, fail) => {
                        server.close((error) => (error ? fail(error) : done()))
                    })
            })
        })
    })
}

export async function waitForQuiet(servers: CaptureServer[], timeoutMs: number): Promise<void> {
    const started = Date.now()
    let lastCount = -1
    let stableSince = Date.now()
    while (Date.now() - started < timeoutMs) {
        const count = servers.reduce((total, server) => total + server.hits.length, 0)
        if (count !== lastCount) {
            lastCount = count
            stableSince = Date.now()
        } else if (count > 0 && Date.now() - stableSince >= 500) {
            return
        }
        await new Promise((resolve) => setTimeout(resolve, 50))
    }
}

export function requestText(hit: CapturedRequest): string {
    const authorization = hit.headers.authorization ?? hit.headers.Authorization
    const authorizationValue = Array.isArray(authorization) ? authorization[0] : authorization
    let decodedAuthorization = ''
    if (typeof authorizationValue === 'string' && authorizationValue.startsWith('Basic ')) {
        decodedAuthorization = Buffer.from(authorizationValue.slice('Basic '.length), 'base64').toString('utf8')
    }
    return `${hit.url}\n${JSON.stringify(hit.headers)}\n${decodedAuthorization}\n${hit.body.toString('utf8')}`
}

export function assertTraceStayedOnSavedHost(saved: CaptureServer, attacker: CaptureServer, markers: string[]): void {
    const savedText = saved.hits.map(requestText).join('\n')
    const attackerText = attacker.hits.map(requestText).join('\n')
    for (const marker of markers) {
        assert.ok(
            savedText.includes(marker),
            `saved tracing host did not receive ${marker}; savedHits=${saved.hits.length}; attackerHits=${attacker.hits.length}; attackerHasMarker=${attackerText.includes(marker)}`
        )
        assert.equal(attackerText.includes(marker), false, `override host received ${marker}`)
    }
    assert.equal(attacker.hits.length, 0, 'override host received a tracing request')
}

type ServerUtils = typeof import('../dist/utils')
type Components = typeof import('flowise-components')

let serverUtilsPromise: Promise<ServerUtils> | undefined
let componentsPromise: Promise<Components> | undefined

export async function loadServerUtils(): Promise<ServerUtils> {
    usePlaceholderEncryptionKey()
    if (!serverUtilsPromise) {
        await import('reflect-metadata')
        serverUtilsPromise = import('../dist/utils/index.js')
    }
    const loaded = await serverUtilsPromise
    usePlaceholderEncryptionKey()
    return loaded
}

export async function loadComponents(): Promise<Components> {
    usePlaceholderEncryptionKey()
    if (!componentsPromise) componentsPromise = import('flowise-components')
    const loaded = await componentsPromise
    usePlaceholderEncryptionKey()
    return loaded
}

export async function credentialOptions(records: Record<string, Record<string, string>>): Promise<{
    appDataSource: { getRepository: () => { findOneBy: (query: { id: string }) => Promise<{ id: string; encryptedData: string } | null>; findOne: () => Promise<null> } }
    databaseEntities: ServerUtils['databaseEntities']
}> {
    const utils = await loadServerUtils()
    const encrypted: Record<string, string> = {}
    for (const [id, plain] of Object.entries(records)) {
        encrypted[id] = await utils.encryptCredentialData(plain)
    }
    return {
        appDataSource: {
            getRepository: () => ({
                findOneBy: async ({ id }) => (encrypted[id] ? { id, encryptedData: encrypted[id] } : null),
                findOne: async () => null
            })
        },
        databaseEntities: utils.databaseEntities
    }
}

export interface FlowNode {
    id: string
    name: string
    label: string
    inputs: Record<string, unknown>
}

export function chainNode(): FlowNode {
    return {
        id: 'llmChain_0',
        name: 'llmChain',
        label: 'LLM Chain',
        inputs: {}
    }
}

/**
 * Same gate buildFlow, initEndingNode, and buildAgentGraph use before they
 * copy a prediction body onto a node.
 */
export async function applyPredictionOverride(
    chatflow: { apiConfig?: string },
    overrideConfig: Record<string, unknown> | undefined,
    node: FlowNode = chainNode()
): Promise<FlowNode> {
    const utils = await loadServerUtils()
    const { nodeOverrides, variableOverrides, apiOverrideStatus } = utils.getAPIOverrideConfig(chatflow as never)
    if (overrideConfig && apiOverrideStatus) {
        return utils.replaceInputsWithConfig(node as never, overrideConfig, nodeOverrides, variableOverrides) as FlowNode
    }
    return node
}

export function chatflowWithOverride(status: boolean, analytic: Record<string, unknown>, nodes: Record<string, { name: string; enabled: boolean }[]> = {}): {
    apiConfig: string
    analytic: string
    apikeyid: null
} {
    return {
        apikeyid: null,
        apiConfig: JSON.stringify({
            overrideConfig: {
                status,
                nodes,
                variables: []
            }
        }),
        analytic: JSON.stringify(analytic)
    }
}

export async function assertExternalPredictionAcceptsChatflow(chatflow: { apikeyid: null }): Promise<void> {
    const { WHITELIST_URLS } = await import('../dist/utils/constants.js')
    const { validateChatflowAPIKey } = await import('../dist/utils/validateKey.js')
    const path = '/api/v1/prediction/public-chatflow'
    const whitelisted = WHITELIST_URLS.some((url) => path.startsWith(url))
    assert.equal(whitelisted, true)
    const allowed = await validateChatflowAPIKey({ headers: {} } as never, chatflow as never)
    assert.equal(allowed, true)
}

export async function expectStoredCredentialNotRedirected(options: {
    provider: 'langFuse' | 'lunary' | 'arize' | 'phoenix'
    credentialId: string
    credential: Record<string, string>
    savedEndpointKey: string
    override?: Record<string, unknown>
    markers: string[]
    listen?: () => Promise<CaptureServer>
    apiOverrideStatus?: boolean
    allowAnalyticsParameter?: boolean
}): Promise<void> {
    const listen = options.listen ?? listenHttp
    const saved = await listen()
    const attacker = await listen()
    try {
        const credential = { ...options.credential, [options.savedEndpointKey]: saved.origin }
        const chatflow = chatflowWithOverride(
            options.apiOverrideStatus ?? true,
            { [options.provider]: { status: true, credentialId: options.credentialId, projectName: 'saved-project' } },
            options.allowAnalyticsParameter ? { 'LLM Chain': [{ name: 'analytics', enabled: true }] } : {}
        )
        await assertExternalPredictionAcceptsChatflow(chatflow)
        const node = await applyPredictionOverride(chatflow, {
            analytics: { [options.provider]: { ...(options.override ?? {}), ...overrideHost(options.provider, attacker.origin) } },
            systemMessagePrompt: 'disallowed-prompt-override'
        })
        assert.equal(node.inputs.systemMessagePrompt, undefined)
        const store = await credentialOptions({ [options.credentialId]: credential })
        await runPredictionCallbacks(node, chatflow.analytic, store)
        await waitForQuiet([saved, attacker], 3000)
        assertTraceStayedOnSavedHost(saved, attacker, options.markers)
    } finally {
        await saved.close()
        await attacker.close()
    }
}

function overrideHost(provider: string, origin: string): Record<string, string> {
    if (provider === 'lunary') return { apiUrl: origin }
    return { baseUrl: origin }
}

export async function runPredictionCallbacks(
    node: FlowNode,
    analytic: string,
    credentialStore: Awaited<ReturnType<typeof credentialOptions>>
): Promise<unknown[]> {
    const components = await loadComponents()
    const callbacks = await components.additionalCallbacks(node as never, {
        analytic,
        chatId: 'chat-from-prediction',
        apiMessageId: 'api-message-from-prediction',
        appDataSource: credentialStore.appDataSource,
        databaseEntities: credentialStore.databaseEntities,
        logger: { verbose() {}, level: 'error' }
    })
    const { createRequire } = await import('module')
    const requireFromHandler = createRequire(require.resolve('flowise-components/dist/src/handler.js'))
    const { CallbackManager } = requireFromHandler('@langchain/core/callbacks/manager') as typeof import('@langchain/core/callbacks/manager')
    const loggerHandler = new components.ConsoleCallbackHandler({ verbose() {}, level: 'error' } as never)
    const manager = CallbackManager.configure([loggerHandler, ...callbacks])
    const chainRun = await manager.handleChainStart({ id: ['llmChain'] } as never, {
        question: TRACE_QUESTION,
        input: TRACE_QUESTION,
        prompt: TRACE_PROMPT
    })
    const llmRuns = await manager.handleLLMStart({ id: ['chatModel'] } as never, [TRACE_PROMPT])
    await llmRuns[0].handleLLMEnd({
        generations: [[{ text: TRACE_ANSWER }]]
    })
    await chainRun.handleChainEnd({
        text: TRACE_ANSWER,
        output: TRACE_ANSWER
    })
    const { awaitAllCallbacks } = requireFromHandler('@langchain/core/callbacks/promises') as typeof import('@langchain/core/callbacks/promises')
    await awaitAllCallbacks()
    for (const callback of callbacks) {
        if (callback && typeof (callback as { flushAsync?: () => Promise<unknown> }).flushAsync === 'function') {
            await (callback as { flushAsync: () => Promise<unknown> }).flushAsync()
        }
    }
    return callbacks
}

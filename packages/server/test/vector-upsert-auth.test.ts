/**
 * Spec for the vector upsert authentication gap.
 *
 * These tests expect an unauthenticated caller to be refused before the
 * embedding provider is called and before the vector store or upsert history
 * is written. They fail while POST /api/v1/vector/upsert/:id is on the public
 * allowlist and a chatflow with no per-flow key is treated as authorized.
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'fs'
import net from 'net'
import os from 'os'
import path from 'path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const thisFile = fileURLToPath(import.meta.url)
const thisDir = path.dirname(thisFile)

const PLATFORM_USER = 'platform-user'
const PLATFORM_PASSWORD = 'platform-pass'
const BOGUS_BEARER = 'placeholder-not-a-credential'

const CASE = process.env.VECTOR_UPSERT_AUTH_CASE

if (!CASE) {
    const modes = ['with-platform-login', 'without-platform-login']
    let failed = false
    for (const mode of modes) {
        const code = await new Promise<number>((resolve) => {
            const child = spawn(process.execPath, ['--experimental-strip-types', '--test', '--test-timeout', '180000', thisFile], {
                stdio: 'inherit',
                env: {
                    ...process.env,
                    VECTOR_UPSERT_AUTH_CASE: mode,
                    DISABLE_FLOWISE_TELEMETRY: 'true'
                }
            })
            child.on('exit', (exitCode) => resolve(exitCode ?? 1))
        })
        if (code !== 0) failed = true
    }
    process.exit(failed ? 1 : 0)
} else {
    const withPlatformLogin = CASE === 'with-platform-login'
    const docId = 'plainText_0'
    const embeddingId = 'countingEmbeddings_0'
    const vectorId = 'memoryVectorStore_0'

    let baseUrl = ''
    let tempDir = ''
    let storageDir = ''
    let serverModule: typeof import('../dist/index')
    let publishedId = ''
    let privateId = ''
    let keyedId = ''
    let platformApiKey = ''

    function flowData(marker: string) {
        return {
            nodes: [
                {
                    id: docId,
                    data: {
                        id: docId,
                        label: 'Plain Text',
                        name: 'plainText',
                        type: 'Document',
                        category: 'Document Loaders',
                        inputParams: [{ label: 'Text', name: 'text', type: 'string' }],
                        inputAnchors: [],
                        inputs: { text: marker },
                        outputAnchors: [
                            {
                                id: `${docId}-output-document-Document`,
                                name: 'document',
                                label: 'Document',
                                type: 'Document'
                            }
                        ],
                        outputs: { output: 'document' }
                    }
                },
                {
                    id: embeddingId,
                    data: {
                        id: embeddingId,
                        label: 'Probe Embeddings',
                        name: 'countingEmbeddings',
                        type: 'ProbeEmbeddings',
                        category: 'Embeddings',
                        inputParams: [],
                        inputAnchors: [],
                        inputs: {},
                        outputAnchors: [
                            {
                                id: `${embeddingId}-output-countingEmbeddings-Embeddings`,
                                name: 'countingEmbeddings',
                                label: 'ProbeEmbeddings',
                                type: 'Embeddings'
                            }
                        ],
                        outputs: {}
                    }
                },
                {
                    id: vectorId,
                    data: {
                        id: vectorId,
                        label: 'In-Memory Vector Store',
                        name: 'memoryVectorStore',
                        type: 'Memory',
                        category: 'Vector Stores',
                        inputParams: [
                            { label: 'Document', name: 'document', type: 'Document', list: true },
                            { label: 'Embeddings', name: 'embeddings', type: 'Embeddings' }
                        ],
                        inputAnchors: [],
                        inputs: {
                            document: [`{{${docId}.data.instance}}`],
                            embeddings: `{{${embeddingId}.data.instance}}`
                        },
                        outputAnchors: [],
                        outputs: {}
                    }
                }
            ],
            edges: [
                {
                    source: docId,
                    target: vectorId,
                    sourceHandle: `${docId}-output-document-Document`,
                    targetHandle: `${vectorId}-input-document-Document`
                },
                {
                    source: embeddingId,
                    target: vectorId,
                    sourceHandle: `${embeddingId}-output-countingEmbeddings-Embeddings`,
                    targetHandle: `${vectorId}-input-embeddings-Embeddings`
                }
            ]
        }
    }

    function freePort(): Promise<number> {
        return new Promise((resolve, reject) => {
            const server = net.createServer()
            server.once('error', reject)
            server.listen(0, '127.0.0.1', () => {
                const address = server.address()
                if (!address || typeof address === 'string') {
                    reject(new Error('no port'))
                    return
                }
                const { port } = address
                server.close(() => resolve(port))
            })
        })
    }

    function resetProbe() {
        global.__vectorUpsertEmbeddingCalls = []
    }

    function embeddedTexts(): string[] {
        const calls = (global.__vectorUpsertEmbeddingCalls || []) as string[][]
        return calls.flat()
    }

    async function historyFor(chatflowId: string) {
        const { UpsertHistory } = await import('../dist/database/entities/UpsertHistory.js')
        const app = serverModule.getInstance()
        return app.AppDataSource.getRepository(UpsertHistory).findBy({ chatflowid: chatflowId })
    }

    function storageEntries(): string[] {
        if (!fs.existsSync(storageDir)) return []
        return fs.readdirSync(storageDir)
    }

    async function request(method: string, urlPath: string, body?: unknown, headers: Record<string, string> = {}) {
        const response = await fetch(baseUrl + urlPath, {
            method,
            headers: {
                'content-type': 'application/json',
                ...headers
            },
            body: body === undefined ? undefined : JSON.stringify(body)
        })
        const text = await response.text()
        let parsed: unknown = text
        try {
            parsed = text ? JSON.parse(text) : text
        } catch {
            parsed = text
        }
        return { status: response.status, body: parsed }
    }

    function basicAuthHeader() {
        return 'Basic ' + Buffer.from(`${PLATFORM_USER}:${PLATFORM_PASSWORD}`).toString('base64')
    }

    async function assertRefused(chatflowId: string, urlPath: string, headers: Record<string, string>, body: unknown, label: string) {
        resetProbe()
        const beforeFiles = storageEntries()
        const beforeHistory = chatflowId ? (await historyFor(chatflowId)).length : 0
        const response = await request('POST', urlPath, body, headers)
        const texts = embeddedTexts()
        const afterHistory = chatflowId ? (await historyFor(chatflowId)).length : 0
        const newFiles = storageEntries().filter((name) => !beforeFiles.includes(name))
        const detail = `${label}: status=${response.status} body=${JSON.stringify(response.body).slice(0, 400)} embeddings=${JSON.stringify(texts)} newHistory=${afterHistory - beforeHistory} files=${JSON.stringify(newFiles)}`
        assert.deepEqual(texts, [], detail)
        assert.equal(afterHistory - beforeHistory, 0, detail)
        assert.deepEqual(newFiles, [], detail)
        assert.ok(response.status < 200 || response.status >= 300, detail)
    }

    test.before(async () => {
        tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vector-upsert-auth-'))
        storageDir = path.join(tempDir, 'storage')
        fs.mkdirSync(storageDir)
        const databaseDir = path.join(tempDir, 'db')
        fs.mkdirSync(databaseDir)
        process.env.HOME = tempDir
        process.env.DATABASE_TYPE = 'sqlite'
        process.env.DATABASE_PATH = databaseDir
        process.env.APIKEY_PATH = tempDir
        process.env.SECRETKEY_PATH = tempDir
        process.env.BLOB_STORAGE_PATH = storageDir
        process.env.DISABLE_FLOWISE_TELEMETRY = 'true'
        process.env.FLOWISE_SECRETKEY_OVERWRITE = 'test-only-encryption-key-placeholder'
        process.env.HOST = '127.0.0.1'
        process.env.PORT = String(await freePort())
        delete process.env.MODE
        if (withPlatformLogin) {
            process.env.FLOWISE_USERNAME = PLATFORM_USER
            process.env.FLOWISE_PASSWORD = PLATFORM_PASSWORD
        } else {
            delete process.env.FLOWISE_USERNAME
            delete process.env.FLOWISE_PASSWORD
        }

        serverModule = await import('../dist/index.js')
        await serverModule.start()
        baseUrl = `http://127.0.0.1:${process.env.PORT}`

        const deadline = Date.now() + 30000
        let lastError: unknown
        while (Date.now() < deadline) {
            try {
                const ping = await fetch(baseUrl + '/api/v1/ping')
                if (ping.status === 200) break
                lastError = new Error(`ping status ${ping.status}`)
            } catch (error) {
                lastError = error
            }
            await new Promise((resolve) => setTimeout(resolve, 200))
        }
        const ping = await fetch(baseUrl + '/api/v1/ping')
        assert.equal(ping.status, 200, `server did not start: ${lastError}`)

        const app = serverModule.getInstance()
        assert.ok(app.nodesPool.componentNodes.plainText, 'plainText node was not loaded')
        assert.ok(app.nodesPool.componentNodes.memoryVectorStore, 'memoryVectorStore node was not loaded')
        app.nodesPool.componentNodes.countingEmbeddings = {
            name: 'countingEmbeddings',
            filePath: path.resolve(thisDir, 'fixtures/countingEmbeddings.js')
        }

        const { ChatFlow } = await import('../dist/database/entities/ChatFlow.js')
        const repository = app.AppDataSource.getRepository(ChatFlow)
        const published = await repository.save(
            repository.create({
                name: 'published-chatbot',
                flowData: JSON.stringify(flowData('published-chatbot-document')),
                isPublic: true,
                deployed: true,
                apikeyid: null
            })
        )
        const unlisted = await repository.save(
            repository.create({
                name: 'unlisted-chatflow',
                flowData: JSON.stringify(flowData('unlisted-chatflow-document')),
                isPublic: false,
                deployed: false,
                apikeyid: ''
            })
        )
        const apiKeyUtils = await import('../dist/utils/apiKey.js')
        const keys = await apiKeyUtils.addAPIKey('per-flow-key')
        const created = keys.find((key: { keyName?: string }) => key.keyName === 'per-flow-key')
        assert.ok(created?.id, 'per-flow key was not created')
        platformApiKey = created.apiKey
        const keyed = await repository.save(
            repository.create({
                name: 'keyed-chatflow',
                flowData: JSON.stringify(flowData('keyed-chatflow-document')),
                isPublic: false,
                apikeyid: created.id
            })
        )
        publishedId = published.id
        privateId = unlisted.id
        keyedId = keyed.id
    }, { timeout: 180000 })

    test.after(async () => {
        const app = serverModule?.getInstance?.()
        if (app?.AppDataSource?.isInitialized) {
            await app.AppDataSource.destroy()
        }
        const handles = (process as unknown as { _getActiveHandles?: () => Array<{ close?: (cb: () => void) => void; listening?: boolean }> })._getActiveHandles?.() || []
        await Promise.all(
            handles
                .filter((handle) => handle && handle.listening && typeof handle.close === 'function')
                .map((handle) => new Promise<void>((resolve) => handle.close!(() => resolve())))
        )
    })

    test('a published chatbot id is readable without credentials and has no per-flow key', async () => {
        const response = await request('GET', `/api/v1/public-chatflows/${publishedId}`)
        assert.equal(response.status, 200)
        const body = response.body as { id?: string; apikeyid?: string }
        assert.equal(body.id, publishedId)
        assert.ok(!body.apikeyid)
    })

    test('unauthenticated upsert of a published chatbot does not embed or write', async () => {
        const discovered = await request('GET', `/api/v1/public-chatflows/${publishedId}`)
        const id = (discovered.body as { id: string }).id
        await assertRefused(
            id,
            `/api/v1/vector/upsert/${id}`,
            {},
            { chatflowId: keyedId, overrideConfig: { chatflowid: keyedId } },
            'published upsert without credentials'
        )
        assert.equal((await historyFor(keyedId)).length, 0, 'body chatflow id was upserted')
        assert.ok(!embeddedTexts().includes('keyed-chatflow-document'))
    })

    test('a bearer placeholder does not authorize upsert of a published chatbot', async () => {
        await assertRefused(
            publishedId,
            `/api/v1/vector/upsert/${publishedId}`,
            { authorization: `Bearer ${BOGUS_BEARER}` },
            {},
            'published upsert with placeholder bearer'
        )
    })

    test('an empty per-flow key on a non-public chatflow does not authorize upsert', async () => {
        await assertRefused(privateId, `/api/v1/vector/upsert/${privateId}`, {}, {}, 'unlisted upsert without credentials')
    })

    test('internal header without platform login does not authorize the public upsert', async () => {
        const headers: Record<string, string> = { 'x-request-from': 'internal' }
        if (withPlatformLogin) headers.authorization = basicAuthHeader()
        if (withPlatformLogin) {
            resetProbe()
            const beforePublished = (await historyFor(publishedId)).length
            const beforeKeyed = (await historyFor(keyedId)).length
            const response = await request('POST', `/api/v1/vector/upsert/${publishedId}`, {}, headers)
            assert.equal(response.status, 200, JSON.stringify(response.body).slice(0, 400))
            assert.ok(embeddedTexts().includes('published-chatbot-document'))
            assert.ok(!embeddedTexts().includes('keyed-chatflow-document'))
            assert.equal((await historyFor(publishedId)).length - beforePublished, 1)
            assert.equal((await historyFor(keyedId)).length - beforeKeyed, 0)
        } else {
            await assertRefused(
                publishedId,
                `/api/v1/vector/upsert/${publishedId}`,
                headers,
                {},
                'public upsert with internal header and no platform login'
            )
        }
    })

    test('a platform API key upserts only the chatflow in the path', async () => {
        resetProbe()
        const beforeKeyed = (await historyFor(keyedId)).length
        const beforePublished = (await historyFor(publishedId)).length
        const response = await request(
            'POST',
            `/api/v1/vector/upsert/${keyedId}`,
            { chatflowId: publishedId },
            { authorization: `Bearer ${platformApiKey}` }
        )
        assert.equal(response.status, 200, JSON.stringify(response.body).slice(0, 500))
        assert.ok(embeddedTexts().includes('keyed-chatflow-document'))
        assert.ok(!embeddedTexts().includes('published-chatbot-document'))
        assert.equal((await historyFor(keyedId)).length - beforeKeyed, 1)
        assert.equal((await historyFor(publishedId)).length - beforePublished, 0)
    })

    test('a per-flow key is required when the chatflow has one', async () => {
        await assertRefused(keyedId, `/api/v1/vector/upsert/${keyedId}`, {}, {}, 'keyed upsert without credentials')
        await assertRefused(
            keyedId,
            `/api/v1/vector/upsert/${keyedId}`,
            { authorization: `Bearer ${BOGUS_BEARER}` },
            {},
            'keyed upsert with placeholder bearer'
        )
    })

    test('upsert without an id does not write a vector store', async () => {
        resetProbe()
        const before = storageEntries()
        const beforePublished = (await historyFor(publishedId)).length
        const beforeKeyed = (await historyFor(keyedId)).length
        const response = await request('POST', '/api/v1/vector/upsert/', { chatflowId: keyedId }, {})
        const detail = `upsert without id status=${response.status} body=${JSON.stringify(response.body).slice(0, 300)} embeddings=${JSON.stringify(embeddedTexts())}`
        assert.deepEqual(embeddedTexts(), [], detail)
        assert.equal((await historyFor(publishedId)).length - beforePublished, 0, detail)
        assert.equal((await historyFor(keyedId)).length - beforeKeyed, 0, detail)
        assert.ok(response.status < 200 || response.status >= 300, detail)
        assert.deepEqual(
            storageEntries().filter((name) => !before.includes(name)),
            [],
            detail
        )
    })

    test('internal upsert without a platform credential does not embed or write', async () => {
        const headers: Record<string, string> = {}
        await assertRefused(publishedId, `/api/v1/vector/internal-upsert/${publishedId}`, headers, {}, 'internal upsert without credentials')
        await assertRefused(
            keyedId,
            `/api/v1/vector/internal-upsert/${keyedId}`,
            { 'x-request-from': 'internal' },
            {},
            'internal upsert with internal header and no credential'
        )
    })

    test('document store upsert and vector insert are not anonymous', async () => {
        resetProbe()
        const upsert = await request('POST', `/api/v1/document-store/upsert/${publishedId}`, { chatflowId: publishedId }, {})
        const insert = await request('POST', '/api/v1/document-store/vectorstore/insert', { storeId: publishedId }, {})
        assert.ok(upsert.status === 401 || upsert.status === 403, `document store upsert status ${upsert.status}`)
        assert.ok(insert.status === 401 || insert.status === 403, `document store insert status ${insert.status}`)
        assert.deepEqual(embeddedTexts(), [])
    })

    test('platform API key still upserts a published chatbot and does not upsert a different one', async () => {
        resetProbe()
        const beforePrivate = (await historyFor(privateId)).length
        const beforePublished = (await historyFor(publishedId)).length
        const response = await request(
            'POST',
            `/api/v1/vector/upsert/${privateId}`,
            { chatflowId: publishedId, overrideConfig: { chatflowid: publishedId } },
            { authorization: `Bearer ${platformApiKey}` }
        )
        assert.equal(response.status, 200, JSON.stringify(response.body).slice(0, 500))
        const texts = embeddedTexts()
        assert.ok(texts.includes('unlisted-chatflow-document'), JSON.stringify(texts))
        assert.ok(!texts.includes('published-chatbot-document'), JSON.stringify(texts))
        assert.equal((await historyFor(privateId)).length - beforePrivate, 1)
        assert.equal((await historyFor(publishedId)).length - beforePublished, 0)
    })
}

declare global {
    // Counts texts the configured embedding provider received during upsert.
    var __vectorUpsertEmbeddingCalls: string[][] | undefined
}

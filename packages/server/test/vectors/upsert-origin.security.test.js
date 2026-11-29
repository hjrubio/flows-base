'use strict'

/**
 * Security spec for vector upsert authorization.
 *
 * These tests fail while an unauthenticated caller can write the vector index
 * of a domain-restricted chatflow that has no chatflow API key. They pass
 * once that write is refused before any document, history row, or uploaded
 * file is stored.
 *
 * Not covered here: MODE=queue (the same upsertVector function hands the job
 * to Redis). Document-store insert routes are not on the unauthenticated
 * allowlist and are not part of this case.
 */

const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const fs = require('node:fs')
const http = require('node:http')
const os = require('node:os')
const path = require('node:path')
const { after, before, describe, test } = require('node:test')

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'flowise-upsert-origin-'))
const appUser = `user-${crypto.randomBytes(4).toString('hex')}`
const appPassword = crypto.randomBytes(12).toString('hex')

process.env.HOME = root
process.env.DATABASE_PATH = path.join(root, 'db')
process.env.APIKEY_PATH = path.join(root, 'keys')
process.env.SECRETKEY_PATH = path.join(root, 'secret')
process.env.BLOB_STORAGE_PATH = path.join(root, 'blob')
process.env.DISABLE_FLOWISE_TELEMETRY = 'true'
process.env.PORT = '18765'
process.env.FLOWISE_USERNAME = appUser
process.env.FLOWISE_PASSWORD = appPassword
delete process.env.MODE
delete process.env.STORAGE_TYPE

for (const dir of ['db', 'keys', 'secret', 'blob']) {
    fs.mkdirSync(path.join(root, dir), { recursive: true })
}

const originalCreateServer = http.createServer
let httpServer
http.createServer = function createServer(...args) {
    const server = originalCreateServer.apply(this, args)
    httpServer = server
    return server
}

const { start, getInstance } = require('../../dist/index')
const { ChatFlow } = require('../../dist/database/entities/ChatFlow')
const { UpsertHistory } = require('../../dist/database/entities/UpsertHistory')
const { addAPIKey } = require('../../dist/utils/apiKey')
const { Repository } = require('typeorm')

const componentsRoot = path.dirname(require.resolve('flowise-components/package.json'))
const { MemoryVectorStore } = require(require.resolve('langchain/vectorstores/memory', { paths: [componentsRoot] }))
const plainTextModule = require(path.join(componentsRoot, 'dist/nodes/documentloaders/PlainText/PlainText.js'))
const memoryModule = require(path.join(componentsRoot, 'dist/nodes/vectorstores/InMemory/InMemoryVectorStore.js'))

const OPERATOR_TEXT = 'operator-indexed-sentence'
const ATTACKER_TEXT = 'attacker-poisoned-sentence'
const ATTACKER_FILE_TEXT = 'attacker-uploaded-sentence'
const OTHER_TEXT = 'authorized-flow-sentence'
const REFRESHED_TEXT = 'refetched-flow-sentence'
const TRUSTED_ORIGIN = 'https://trusted.example'
const EVIL_ORIGIN = 'https://evil.example'
const BASE = `http://127.0.0.1:${process.env.PORT}`

const recordedStores = []
const originalFromDocuments = MemoryVectorStore.fromDocuments
MemoryVectorStore.fromDocuments = async function fromDocuments(...args) {
    const store = await originalFromDocuments.apply(this, args)
    recordedStores.push(store)
    return store
}

const originalFindOneBy = Repository.prototype.findOneBy
let findOneBySwap

Repository.prototype.findOneBy = async function findOneBy(where) {
    const row = await originalFindOneBy.call(this, where)
    if (findOneBySwap && this.metadata && this.metadata.name === 'ChatFlow') {
        return findOneBySwap(where, row)
    }
    return row
}

function flowData(text) {
    const plainNode = new plainTextModule.nodeClass()
    const memoryNode = new memoryModule.nodeClass()
    return JSON.stringify({
        nodes: [
            {
                id: 'plainText_0',
                data: {
                    id: 'plainText_0',
                    name: 'plainText',
                    label: plainNode.label,
                    category: plainNode.category,
                    inputs: { text },
                    inputParams: plainNode.inputs,
                    outputs: { output: 'document' }
                }
            },
            {
                id: 'deterministicEmbeddings_0',
                data: {
                    id: 'deterministicEmbeddings_0',
                    name: 'deterministicEmbeddings',
                    label: 'Deterministic Embeddings',
                    category: 'Embeddings',
                    inputs: {},
                    inputParams: [],
                    outputs: {}
                }
            },
            {
                id: 'memoryVectorStore_0',
                data: {
                    id: 'memoryVectorStore_0',
                    name: 'memoryVectorStore',
                    label: memoryNode.label,
                    category: memoryNode.category,
                    inputs: {
                        document: ['{{plainText_0.data.instance}}'],
                        embeddings: '{{deterministicEmbeddings_0.data.instance}}'
                    },
                    inputParams: memoryNode.inputs,
                    outputs: {}
                }
            }
        ],
        edges: [
            { id: 'e-doc', source: 'plainText_0', target: 'memoryVectorStore_0' },
            { id: 'e-emb', source: 'deterministicEmbeddings_0', target: 'memoryVectorStore_0' }
        ]
    })
}

function filesContaining(dir, needle) {
    if (!fs.existsSync(dir)) return []
    const hits = []
    const stack = [dir]
    const needleBuffer = Buffer.from(needle)
    while (stack.length) {
        const current = stack.pop()
        for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
            const fullPath = path.join(current, entry.name)
            if (entry.isDirectory()) {
                stack.push(fullPath)
            } else if (fs.readFileSync(fullPath).includes(needleBuffer)) {
                hits.push(fullPath)
            }
        }
    }
    return hits
}

function writtenContents() {
    return recordedStores.flatMap((store) => (store.memoryVectors || []).map((vector) => vector.content))
}

async function historyCount(app, chatflowId) {
    return app.AppDataSource.getRepository(UpsertHistory).count({ where: { chatflowid: chatflowId } })
}

async function postJson(urlPath, { origin, authorization, body } = {}) {
    const headers = { 'content-type': 'application/json' }
    if (origin) headers.origin = origin
    if (authorization) headers.authorization = authorization
    const response = await fetch(`${BASE}${urlPath}`, {
        method: 'POST',
        headers,
        body: JSON.stringify(body ?? {})
    })
    const text = await response.text()
    return { status: response.status, text }
}

async function resetObservedWrites(app, chatflowId) {
    recordedStores.length = 0
    await app.AppDataSource.getRepository(UpsertHistory).delete({ chatflowid: chatflowId })
}

async function assertRefused(app, chatflowId, response) {
    assert.ok(response.status >= 400, `expected the upsert to be refused, received HTTP ${response.status}: ${response.text}`)
    assert.equal(recordedStores.length, 0, `vector store received documents: ${JSON.stringify(writtenContents())}`)
    assert.equal(await historyCount(app, chatflowId), 0, 'upsert history was saved')
    assert.equal(response.text.includes(OPERATOR_TEXT), false)
    assert.equal(response.text.includes(ATTACKER_TEXT), false)
    assert.equal(response.text.includes(ATTACKER_FILE_TEXT), false)
}

describe('vector upsert origin and api key', { concurrency: 1 }, () => {
    let app
    let chatflowKey
    let restrictedId
    let overridableId
    let authorizedId

    before(async () => {
        await start()
        app = getInstance()
        app.nodesPool.componentNodes.deterministicEmbeddings = {
            name: 'deterministicEmbeddings',
            filePath: path.join(__dirname, 'deterministicEmbeddings.node.js')
        }

        const createdKeys = await addAPIKey('upsert-origin-test')
        chatflowKey = createdKeys[createdKeys.length - 1]

        const restrictedConfig = {
            deployed: true,
            isPublic: true,
            apikeyid: null,
            chatbotConfig: JSON.stringify({
                allowedOrigins: [TRUSTED_ORIGIN],
                allowedOriginsError: 'This site is not allowed to access this chatbot'
            })
        }
        const restricted = await app.AppDataSource.getRepository(ChatFlow).save({
            name: 'domain-restricted',
            flowData: flowData(OPERATOR_TEXT),
            ...restrictedConfig
        })
        restrictedId = restricted.id

        const overridable = await app.AppDataSource.getRepository(ChatFlow).save({
            name: 'domain-restricted-override',
            flowData: flowData(OPERATOR_TEXT),
            ...restrictedConfig,
            apiConfig: JSON.stringify({
                overrideConfig: {
                    status: true,
                    nodes: {
                        'Plain Text': [{ name: 'text', enabled: true, type: 'string' }]
                    },
                    variables: []
                }
            })
        })
        overridableId = overridable.id

        const authorized = await app.AppDataSource.getRepository(ChatFlow).save({
            name: 'api-key-chatflow',
            flowData: flowData(OTHER_TEXT),
            deployed: true,
            isPublic: false,
            apikeyid: chatflowKey.id,
            chatbotConfig: JSON.stringify({
                allowedOrigins: [TRUSTED_ORIGIN],
                allowedOriginsError: 'This site is not allowed to access this chatbot'
            })
        })
        authorizedId = authorized.id
    })

    after(async () => {
        Repository.prototype.findOneBy = originalFindOneBy
        MemoryVectorStore.fromDocuments = originalFromDocuments
        if (httpServer) {
            await new Promise((resolve) => httpServer.close(resolve))
        }
    })

    test('a chatflow api key upserts only that chatflow', async () => {
        recordedStores.length = 0
        const response = await postJson(`/api/v1/vector/upsert/${authorizedId}`, {
            authorization: `Bearer ${chatflowKey.apiKey}`
        })
        assert.equal(response.status, 200, response.text)
        assert.ok(writtenContents().includes(OTHER_TEXT))
        assert.equal(writtenContents().includes(OPERATOR_TEXT), false)
        assert.equal(await historyCount(app, authorizedId), 1)
        assert.equal(await historyCount(app, restrictedId), 0)
    })

    test('omitted origin does not upsert a domain-restricted chatflow without an api key', async () => {
        await resetObservedWrites(app, restrictedId)
        const response = await postJson(`/api/v1/vector/upsert/${restrictedId}`)
        await assertRefused(app, restrictedId, response)
    })

    test('a disallowed origin does not upsert a domain-restricted chatflow without an api key', async () => {
        await resetObservedWrites(app, restrictedId)
        const response = await postJson(`/api/v1/vector/upsert/${restrictedId}`, { origin: EVIL_ORIGIN })
        await assertRefused(app, restrictedId, response)
    })

    test('an allowed origin is not enough to upsert without a chatflow api key', async () => {
        await resetObservedWrites(app, restrictedId)
        const response = await postJson(`/api/v1/vector/upsert/${restrictedId}`, { origin: TRUSTED_ORIGIN })
        await assertRefused(app, restrictedId, response)
    })

    test('override text from an anonymous caller is not written', async () => {
        await resetObservedWrites(app, overridableId)
        const response = await postJson(`/api/v1/vector/upsert/${overridableId}`, {
            body: { overrideConfig: { text: ATTACKER_TEXT } }
        })
        await assertRefused(app, overridableId, response)
        assert.equal(writtenContents().includes(ATTACKER_TEXT), false)
        assert.equal(writtenContents().includes(OPERATOR_TEXT), false)
    })

    test('an uploaded file is not stored and is not indexed', async () => {
        await resetObservedWrites(app, restrictedId)
        fs.rmSync(process.env.BLOB_STORAGE_PATH, { recursive: true, force: true })
        fs.mkdirSync(path.join(process.env.BLOB_STORAGE_PATH, 'uploads'), { recursive: true })
        const form = new FormData()
        form.append('files', new Blob([ATTACKER_FILE_TEXT], { type: 'text/plain' }), 'poison.txt')
        const response = await fetch(`${BASE}/api/v1/vector/upsert/${restrictedId}`, {
            method: 'POST',
            body: form
        })
        const text = await response.text()
        await assertRefused(app, restrictedId, { status: response.status, text })
        assert.deepEqual(filesContaining(process.env.BLOB_STORAGE_PATH, ATTACKER_FILE_TEXT), [])
    })

    test('a key for a different chatflow does not authorize this upsert', async () => {
        await resetObservedWrites(app, restrictedId)
        const response = await postJson(`/api/v1/vector/upsert/${restrictedId}`, {
            authorization: `Bearer ${chatflowKey.apiKey}`,
            origin: TRUSTED_ORIGIN
        })
        await assertRefused(app, restrictedId, response)
        assert.equal(writtenContents().includes(OPERATOR_TEXT), false)
        assert.equal(writtenContents().includes(OTHER_TEXT), false)
    })

    test('re-reading the chatflow between a check and the upsert still does not write', async () => {
        await resetObservedWrites(app, restrictedId)
        let lookups = 0
        findOneBySwap = (where, row) => {
            if (!where || where.id !== restrictedId || !row) return row
            lookups += 1
            if (lookups === 1) return row
            const swapped = Object.assign(new ChatFlow(), row)
            swapped.flowData = flowData(REFRESHED_TEXT)
            return swapped
        }
        try {
            const response = await postJson(`/api/v1/vector/upsert/${restrictedId}`)
            await assertRefused(app, restrictedId, response)
            assert.equal(writtenContents().includes(REFRESHED_TEXT), false)
            assert.equal(writtenContents().includes(OPERATOR_TEXT), false)
        } finally {
            findOneBySwap = undefined
        }
    })

    test('internal upsert without application credentials does not write', async () => {
        await resetObservedWrites(app, restrictedId)
        const headers = { 'content-type': 'application/json', 'x-request-from': 'internal' }
        const response = await fetch(`${BASE}/api/v1/vector/internal-upsert/${restrictedId}`, {
            method: 'POST',
            headers,
            body: JSON.stringify({})
        })
        const text = await response.text()
        await assertRefused(app, restrictedId, { status: response.status, text })
    })
})

/**
 * Spec for the missing allowed-origin check on public file upload.
 *
 * These tests fail while the vulnerability is present. They pass once an upload
 * is refused, with nothing written into chatflow storage, unless the chatflow
 * that receives the file is the chatflow that was authorized.
 *
 * Untested on purpose:
 * - POST /api/v1/prediction/:id permanent storage. The origin check in
 *   predictionsController runs before utilBuildChatflow writes chatflow storage.
 *   A missing Origin is still allowed there; this file does not require that
 *   endpoint to fail closed.
 * - Multer's temporary upload directory is not the chatflow storage the finding
 *   describes.
 * - Document-store and OpenAI-assistant uploads are not on the public whitelist.
 */
const assert = require('node:assert/strict')
const { after, before, describe, test } = require('node:test')
const fs = require('node:fs')
const http = require('node:http')
const os = require('node:os')
const path = require('node:path')
const { randomUUID } = require('node:crypto')

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'flowise-attachment-origin-'))
const databaseDir = path.join(tempRoot, 'db')
const storageDir = path.join(tempRoot, 'storage')
const secretDir = path.join(tempRoot, 'secrets')
fs.mkdirSync(databaseDir, { recursive: true })
fs.mkdirSync(storageDir, { recursive: true })
fs.mkdirSync(secretDir, { recursive: true })

process.env.DATABASE_TYPE = 'sqlite'
process.env.DATABASE_PATH = databaseDir
process.env.BLOB_STORAGE_PATH = storageDir
process.env.STORAGE_TYPE = 'local'
process.env.APIKEY_PATH = secretDir
process.env.SECRETKEY_PATH = secretDir
process.env.FLOWISE_SECRETKEY_OVERWRITE = 'placeholder-not-a-secret'
process.env.FLOWISE_USERNAME = 'placeholder-user'
process.env.FLOWISE_PASSWORD = 'placeholder-not-a-secret'
process.env.DISABLE_FLOWISE_TELEMETRY = 'true'
process.env.HOST = '127.0.0.1'
process.env.PORT = '18765'
process.env.CORS_ORIGINS = '*'
delete process.env.MODE

const httpCreateServer = http.createServer
let listeningServer
http.createServer = function createServerPatched(...args) {
    listeningServer = httpCreateServer.apply(this, args)
    return listeningServer
}

require('ts-node').register({
    transpileOnly: false,
    project: path.join(__dirname, '../../tsconfig.json')
})

const { start, getInstance } = require('../../src/index.ts')
const { ChatFlow } = require('../../src/database/entities/ChatFlow.ts')
const { generateSecretHash } = require('../../src/utils/apiKey.ts')
const Layer = require('express/lib/router/layer')

const ALLOWED_ORIGIN = 'https://owner-site.example'
const OTHER_ORIGIN = 'https://other-site.example'
const MARKER = 'RESTRICTED_ATTACHMENT_MARKER'
const PLACEHOLDER_API_KEY = 'placeholder-api-key'

let appServer
let restrictedChatflowId
let otherChatflowId
let privateChatflowId
let openChatflowId

function chatbotConfig(allowedOrigins) {
    return JSON.stringify({
        allowedOrigins,
        allowedOriginsError: 'This site is not allowed to access this chatbot',
        fullFileUpload: { status: true }
    })
}

async function saveChatflow({ id, isPublic, allowedOrigins, apikeyid }) {
    const row = new ChatFlow()
    row.id = id
    row.name = 'origin restriction test'
    row.flowData = JSON.stringify({ nodes: [], edges: [] })
    row.deployed = true
    row.isPublic = isPublic
    row.apikeyid = apikeyid
    row.chatbotConfig = allowedOrigins ? chatbotConfig(allowedOrigins) : JSON.stringify({ fullFileUpload: { status: true } })
    await appServer.AppDataSource.getRepository(ChatFlow).save(row)
    return row
}

function installSecondReadSwap(route) {
    const layer = new Layer('/', {}, function swapChatflowIdOnLaterRead(req, res, next) {
        const otherId = req.get('x-test-second-chatflow')
        if (otherId) {
            let reads = 0
            const current = req.params
            req.params = new Proxy(current, {
                get(target, prop, receiver) {
                    if (prop === 'chatflowId') {
                        reads += 1
                        if (reads > 1) return otherId
                    }
                    return Reflect.get(target, prop, receiver)
                }
            })
        }
        next()
    })
    route.stack.unshift(layer)
}

function findAttachmentRoute(app) {
    const matches = []
    const walk = (stack) => {
        for (const layer of stack || []) {
            if (layer.route && layer.route.path === '/:chatflowId/:chatId') {
                matches.push(layer.route)
            } else if (layer.handle && layer.handle.stack) {
                walk(layer.handle.stack)
            }
        }
    }
    walk(app._router.stack)
    assert.equal(matches.length, 1)
    return matches[0]
}

function storageWritesDuring(chatflowIds, fn) {
    const originalWrite = fs.writeFileSync
    const originalMkdir = fs.mkdirSync
    const hits = []
    const interesting = (filePath) => {
        const value = String(filePath)
        return chatflowIds.some((id) => value.includes(`${path.sep}${id}${path.sep}`) || value.endsWith(`${path.sep}${id}`))
    }
    fs.writeFileSync = function writeFileSyncPatched(filePath, ...rest) {
        if (interesting(filePath)) hits.push(String(filePath))
        return originalWrite.call(fs, filePath, ...rest)
    }
    fs.mkdirSync = function mkdirSyncPatched(filePath, ...rest) {
        if (interesting(filePath)) hits.push(String(filePath))
        return originalMkdir.call(fs, filePath, ...rest)
    }
    return Promise.resolve()
        .then(fn)
        .finally(() => {
            fs.writeFileSync = originalWrite
            fs.mkdirSync = originalMkdir
        })
        .then((result) => ({ result, hits }))
}

async function postAttachment(chatflowId, chatId, { origin, authorization, secondChatflowId, base64, filename, body }) {
    const form = new FormData()
    form.append('files', new Blob([Buffer.from(body)], { type: 'text/plain' }), filename)
    if (base64) form.append('base64', 'true')
    const headers = {}
    if (origin) headers.Origin = origin
    if (authorization) headers.Authorization = authorization
    if (secondChatflowId) headers['x-test-second-chatflow'] = secondChatflowId
    const response = await fetch(`http://127.0.0.1:${process.env.PORT}/api/v1/attachments/${chatflowId}/${chatId}`, {
        method: 'POST',
        headers,
        body: form
    })
    const text = await response.text()
    return { status: response.status, text }
}

async function postVectorUpsert(chatflowId, { origin, filename, body }) {
    const form = new FormData()
    form.append('files', new Blob([Buffer.from(body)], { type: 'text/plain' }), filename)
    form.append('chatId', randomUUID())
    const headers = {}
    if (origin) headers.Origin = origin
    const response = await fetch(`http://127.0.0.1:${process.env.PORT}/api/v1/vector/upsert/${chatflowId}`, {
        method: 'POST',
        headers,
        body: form
    })
    const text = await response.text()
    return { status: response.status, text }
}

async function downloadStoredFile(chatflowId, chatId, filename) {
    const query = new URLSearchParams({ chatflowId, chatId, fileName: filename })
    const response = await fetch(`http://127.0.0.1:${process.env.PORT}/api/v1/get-upload-file?${query}`)
    const text = await response.text()
    return { status: response.status, text }
}

describe('public attachment upload allowed-origin restriction', () => {
    before(async () => {
        await start()
        appServer = getInstance()
        assert.ok(appServer.nodesPool.componentNodes.fileLoader, 'fileLoader node must be loaded')
        installSecondReadSwap(findAttachmentRoute(appServer.app))

        const placeholderKeyId = randomUUID()
        const apiKeyFile = path.join(secretDir, 'api.json')
        const existing = fs.existsSync(apiKeyFile) ? JSON.parse(fs.readFileSync(apiKeyFile, 'utf8')) : []
        existing.push({
            keyName: 'PlaceholderKey',
            apiKey: PLACEHOLDER_API_KEY,
            apiSecret: generateSecretHash(PLACEHOLDER_API_KEY),
            createdAt: '01-Jan-00',
            id: placeholderKeyId
        })
        fs.writeFileSync(apiKeyFile, JSON.stringify(existing))

        restrictedChatflowId = randomUUID()
        otherChatflowId = randomUUID()
        privateChatflowId = randomUUID()
        openChatflowId = randomUUID()
        await saveChatflow({
            id: restrictedChatflowId,
            isPublic: true,
            allowedOrigins: [ALLOWED_ORIGIN]
        })
        await saveChatflow({
            id: otherChatflowId,
            isPublic: true,
            allowedOrigins: [OTHER_ORIGIN]
        })
        await saveChatflow({
            id: privateChatflowId,
            isPublic: false,
            allowedOrigins: [ALLOWED_ORIGIN],
            apikeyid: placeholderKeyId
        })
        await saveChatflow({
            id: openChatflowId,
            isPublic: true,
            allowedOrigins: null
        })

        const deadline = Date.now() + 10000
        let lastError
        while (Date.now() < deadline) {
            try {
                const ping = await fetch(`http://127.0.0.1:${process.env.PORT}/api/v1/ping`)
                if (ping.ok) return
            } catch (error) {
                lastError = error
            }
            await new Promise((resolve) => setTimeout(resolve, 50))
        }
        throw lastError || new Error('server did not accept connections')
    })

    after(async () => {
        if (appServer?.AppDataSource?.isInitialized) {
            await appServer.AppDataSource.destroy()
        }
        if (listeningServer) {
            await new Promise((resolve) => listeningServer.close(resolve))
        }
    })

    test('allowed origin stores the file for that chatflow and a later turn can read it', async () => {
        const chatId = randomUUID()
        const filename = 'allowed.txt'
        const { result, hits } = await storageWritesDuring([restrictedChatflowId], () =>
            postAttachment(restrictedChatflowId, chatId, {
                origin: ALLOWED_ORIGIN,
                filename,
                body: MARKER
            })
        )
        assert.equal(result.status, 200, result.text)
        assert.ok(result.text.includes(MARKER))
        assert.ok(hits.length > 0)
        const downloaded = await downloadStoredFile(restrictedChatflowId, chatId, filename)
        assert.ok(downloaded.text.includes(MARKER))
    })

    test('missing Origin on a domain-restricted public chatflow does not store the file or return success', async () => {
        const chatId = randomUUID()
        const filename = 'missing-origin.txt'
        const { result, hits } = await storageWritesDuring([restrictedChatflowId], () =>
            postAttachment(restrictedChatflowId, chatId, {
                filename,
                body: MARKER
            })
        )
        assert.deepEqual(hits, [])
        assert.equal(result.status, 403, result.text)
        assert.equal(result.text.includes(MARKER), false)
        const downloaded = await downloadStoredFile(restrictedChatflowId, chatId, filename)
        assert.equal(downloaded.text.includes(MARKER), false)
    })

    test('disallowed Origin does not store the file', async () => {
        const chatId = randomUUID()
        const filename = 'evil-origin.txt'
        const { result, hits } = await storageWritesDuring([restrictedChatflowId], () =>
            postAttachment(restrictedChatflowId, chatId, {
                origin: 'https://evil.example',
                filename,
                body: MARKER
            })
        )
        assert.deepEqual(hits, [])
        assert.equal(result.status, 403, result.text)
        assert.equal(result.text.includes(MARKER), false)
    })

    test('an origin allowed for a different chatflow does not store a file for this chatflow', async () => {
        const chatId = randomUUID()
        const filename = 'wrong-chatflow.txt'
        const { result, hits } = await storageWritesDuring([restrictedChatflowId, otherChatflowId], () =>
            postAttachment(restrictedChatflowId, chatId, {
                origin: OTHER_ORIGIN,
                filename,
                body: MARKER
            })
        )
        assert.deepEqual(hits, [])
        assert.equal(result.status, 403, result.text)
        assert.equal(result.text.includes(MARKER), false)
    })

    test('a later read of the chatflow id cannot store the file on a chatflow the origin is not allowed to use', async () => {
        const chatId = randomUUID()
        const filename = 'second-read.txt'
        const { result, hits } = await storageWritesDuring([restrictedChatflowId, otherChatflowId], () =>
            postAttachment(restrictedChatflowId, chatId, {
                origin: OTHER_ORIGIN,
                secondChatflowId: otherChatflowId,
                filename,
                body: MARKER
            })
        )
        assert.deepEqual(hits, [])
        assert.equal(result.status, 403, result.text)
        assert.equal(result.text.includes(MARKER), false)
    })

    test('a private chatflow rejects an upload with no credentials and stores nothing', async () => {
        const chatId = randomUUID()
        const filename = 'private.txt'
        const { result, hits } = await storageWritesDuring([privateChatflowId], () =>
            postAttachment(privateChatflowId, chatId, {
                origin: ALLOWED_ORIGIN,
                filename,
                body: MARKER
            })
        )
        assert.deepEqual(hits, [])
        assert.ok(result.status === 401 || result.status === 403, result.text)
        assert.equal(result.text.includes(MARKER), false)
    })

    test('an authorized caller can upload to the private chatflow from an allowed origin', async () => {
        const chatId = randomUUID()
        const filename = 'private-authorized.txt'
        const { result, hits } = await storageWritesDuring([privateChatflowId], () =>
            postAttachment(privateChatflowId, chatId, {
                origin: ALLOWED_ORIGIN,
                authorization: `Bearer ${PLACEHOLDER_API_KEY}`,
                filename,
                body: MARKER
            })
        )
        assert.equal(result.status, 200, result.text)
        assert.ok(hits.length > 0)
    })

    test('a public chatflow with no allowlist still accepts an upload with no Origin', async () => {
        const chatId = randomUUID()
        const filename = 'open.txt'
        const { result } = await storageWritesDuring([openChatflowId], () =>
            postAttachment(openChatflowId, chatId, {
                filename,
                body: 'open chatbot'
            })
        )
        assert.equal(result.status, 200, result.text)
    })

    test('an unknown chatflow id stores nothing', async () => {
        const missingId = randomUUID()
        const chatId = randomUUID()
        const { result, hits } = await storageWritesDuring([missingId], () =>
            postAttachment(missingId, chatId, {
                origin: ALLOWED_ORIGIN,
                filename: 'missing-flow.txt',
                body: MARKER
            })
        )
        assert.deepEqual(hits, [])
        assert.equal(result.status, 404, result.text)
        assert.equal(result.text.includes(MARKER), false)
    })

    test('vector upsert without an allowed Origin does not store the file', async () => {
        const filename = 'upsert-missing-origin.txt'
        const { result, hits } = await storageWritesDuring([restrictedChatflowId], () =>
            postVectorUpsert(restrictedChatflowId, {
                filename,
                body: MARKER
            })
        )
        assert.deepEqual(hits, [])
        assert.equal(result.status, 403, result.text)
    })

    test('vector upsert with a disallowed Origin does not store the file', async () => {
        const filename = 'upsert-evil-origin.txt'
        const { result, hits } = await storageWritesDuring([restrictedChatflowId], () =>
            postVectorUpsert(restrictedChatflowId, {
                origin: 'https://evil.example',
                filename,
                body: MARKER
            })
        )
        assert.deepEqual(hits, [])
        assert.equal(result.status, 403, result.text)
    })
})

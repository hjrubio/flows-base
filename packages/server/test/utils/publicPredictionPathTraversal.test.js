'use strict'

/**
 * Spec for the public prediction upload path traversal.
 *
 * These tests describe the secure behavior. They fail while chatId (and
 * overrideConfig.sessionId, when it is used as chatId) can escape the local
 * storage root, and they pass once that escape is gone.
 *
 * Run:
 *   pnpm install --filter flowise --filter flowise-components --ignore-scripts
 *   node --test packages/server/test/utils/publicPredictionPathTraversal.test.js
 */

require('reflect-metadata')

const assert = require('node:assert/strict')
const { describe, test, before, after } = require('node:test')
const fs = require('fs')
const http = require('http')
const os = require('os')
const path = require('path')
const Module = require('module')
const ts = require('typescript')

const CHATFLOW_ID = '11111111-1111-4111-8111-111111111111'
const SAFE_CHAT_ID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
const SAFE_TOKEN = 'session_ok'
const ORIGINAL_KEY = 'PLACEHOLDER_ORIGINAL'
const ATTACKER_KEY = 'PLACEHOLDER_ATTACKER'
const FILE_MARKER = 'OUTSIDE_WRITE_MARKER'
const READ_MARKER = 'OUTSIDE_READ_MARKER'

const repoRoot = path.resolve(__dirname, '../../../..')
const stubFileLoader = path.join(__dirname, '../fixtures/stubFileLoader.js')

function emitPackage(root) {
    const options = {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2020,
        esModuleInterop: true,
        experimentalDecorators: true,
        emitDecoratorMetadata: true
    }
    const files = []
    const walk = (dir) => {
        for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
            if (ent.name === 'node_modules' || ent.name === 'dist') continue
            const full = path.join(dir, ent.name)
            if (ent.isDirectory()) walk(full)
            else if (ent.name.endsWith('.ts') && !ent.name.endsWith('.d.ts')) files.push(full)
        }
    }
    for (const sub of ['src', 'nodes', 'credentials']) {
        const dir = path.join(root, sub)
        if (fs.existsSync(dir)) walk(dir)
    }
    for (const file of files) {
        const rel = path.relative(root, file).replace(/\.ts$/, '.js')
        const out = path.join(root, 'dist', rel)
        const source = fs.readFileSync(file, 'utf8')
        const result = ts.transpileModule(source, { compilerOptions: options, fileName: file })
        fs.mkdirSync(path.dirname(out), { recursive: true })
        fs.writeFileSync(out, result.outputText)
    }
}

emitPackage(path.join(repoRoot, 'packages/components'))

process.env.STORAGE_TYPE = 'local'
process.env.APIKEY_STORAGE_TYPE = 'json'
// The HTTP app constructs a TypeORM DataSource at startup. Postgres is a JS
// driver, so the constructor does not need the native sqlite module. Tests
// never call initialize().
process.env.DATABASE_TYPE = 'postgres'
process.env.DATABASE_HOST = '127.0.0.1'
process.env.DATABASE_PORT = '5432'
process.env.DATABASE_USER = 'unused'
process.env.DATABASE_PASSWORD = 'unused'
process.env.DATABASE_NAME = 'unused'
delete process.env.MODE
delete process.env.FLOWISE_USERNAME
delete process.env.FLOWISE_PASSWORD

const state = {
    chatflow: null,
    storage: '',
    home: ''
}

const originalLoad = Module._load
Module._load = function (request, parent, isMain) {
    const req = String(request)
    if (req === './getRunningExpressApp' || req.endsWith('/getRunningExpressApp') || req.endsWith('getRunningExpressApp.ts')) {
        return {
            getRunningExpressApp: () => fakeApp
        }
    }
    return originalLoad.apply(this, arguments)
}

function queryBuilder() {
    const qb = {
        where() {
            return qb
        },
        andWhere() {
            return qb
        },
        orWhere() {
            return qb
        },
        orderBy() {
            return qb
        },
        getMany: async () => [],
        getOne: async () => null
    }
    return qb
}

const fakeApp = {
    AppDataSource: {
        getRepository() {
            return {
                findOneBy: async (where) => {
                    if (where && where.id && state.chatflow && where.id !== state.chatflow.id) return null
                    return state.chatflow
                },
                find: async () => [],
                createQueryBuilder() {
                    return queryBuilder()
                },
                create: (value) => value,
                save: async (value) => value,
                delete: async () => ({ raw: [], affected: 0 })
            }
        }
    },
    sseStreamer: {
        addExternalClient() {},
        removeClient() {},
        streamMetadataEvent() {},
        streamErrorEvent() {}
    },
    telemetry: { sendTelemetry: async () => {} },
    cachePool: {},
    nodesPool: {
        componentNodes: {
            fileLoader: { filePath: stubFileLoader }
        }
    },
    abortControllerPool: { add() {}, remove() {} },
    metricsProvider: undefined
}

require('ts-node').register({
    transpileOnly: true,
    compilerOptions: {
        module: 'commonjs',
        target: 'ES2021',
        esModuleInterop: true,
        experimentalDecorators: true,
        emitDecoratorMetadata: true,
        strict: false,
        skipLibCheck: true
    }
})

const { executeFlow } = require('../../src/utils/buildChatflow.ts')
const { createFileAttachment } = require('../../src/utils/createAttachment.ts')
const { generateSecretHash } = require('../../src/utils/apiKey.ts')
const { App } = require('../../src/index.ts')

const {
    addSingleFileToStorage,
    addArrayFilesToStorage,
    addBase64FilesToStorage,
    getFileFromStorage,
    getStoragePath,
    removeSpecificFileFromStorage,
    removeFolderFromStorage,
    removeFilesFromStorage,
    streamStorageFile
} = require('flowise-components')

function emptyFlow() {
    // One chain node is enough for the public prediction controller to accept the
    // chatflow. It is not a file-processing node. The upload is stored before
    // this graph runs.
    return JSON.stringify({
        nodes: [
            {
                id: 'node-1',
                data: {
                    id: 'node-1',
                    name: 'llmChain',
                    label: 'LLM Chain',
                    category: 'Chains',
                    inputs: {},
                    outputs: { output: 'text' }
                }
            }
        ],
        edges: []
    })
}

function publicChatflow(extra = {}) {
    return {
        id: CHATFLOW_ID,
        name: 'public-embed',
        flowData: emptyFlow(),
        type: 'CHATFLOW',
        apikeyid: '',
        chatbotConfig: null,
        apiConfig: null,
        speechToText: null,
        ...extra
    }
}

function useLayout() {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'flowise-traversal-'))
    const storage = path.join(home, 'storage')
    fs.mkdirSync(storage, { recursive: true })
    // Docker layout: APIKEY_PATH is the parent of BLOB_STORAGE_PATH, so chatId
    // "../.." from storage/<chatflowId> lands on the api key directory.
    process.env.BLOB_STORAGE_PATH = storage
    process.env.APIKEY_PATH = home
    process.env.STORAGE_TYPE = 'local'
    process.env.APIKEY_STORAGE_TYPE = 'json'
    state.home = home
    state.storage = storage
    state.chatflow = publicChatflow()
    return { home, storage }
}

function cleanupLayout() {
    if (state.home && fs.existsSync(state.home)) {
        fs.rmSync(state.home, { recursive: true, force: true })
    }
}

function dataUri(contents) {
    return `data:text/plain;base64,${Buffer.from(contents).toString('base64')}`
}

function keyFile(apiKey, keyName) {
    return JSON.stringify([
        {
            keyName,
            apiKey,
            apiSecret: generateSecretHash(apiKey),
            createdAt: '01-Jan-00',
            id: keyName
        }
    ])
}

function upload(type, name, contents, mime = 'text/plain') {
    return { type, name, mime, data: dataUri(contents) }
}

function relativeToChat(storage, targetDir) {
    return path.relative(path.join(storage, CHATFLOW_ID), targetDir)
}

function realInside(root, candidate) {
    const resolvedRoot = fs.realpathSync(root)
    let resolved = candidate
    const missing = []
    while (!fs.existsSync(resolved)) {
        missing.push(path.basename(resolved))
        resolved = path.dirname(resolved)
        if (resolved === path.dirname(resolved)) break
    }
    resolved = fs.realpathSync(resolved)
    for (const part of missing.reverse()) resolved = path.join(resolved, part)
    const rel = path.relative(resolvedRoot, resolved)
    return rel === '' || (!rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel))
}

function assertNoOutsideWrite(home, storage, extraAbsent = []) {
    const escapedApi = path.join(home, 'api.json')
    if (fs.existsSync(escapedApi)) {
        const body = fs.readFileSync(escapedApi, 'utf8')
        assert.equal(body.includes(ATTACKER_KEY), false, 'api key file must not be replaced')
        assert.equal(body.includes(FILE_MARKER), false, 'api key file must not contain the upload')
    }
    for (const target of extraAbsent) {
        assert.equal(fs.existsSync(target), false, `path outside storage must not be created: ${target}`)
    }
    const walk = (dir) => {
        if (!fs.existsSync(dir)) return
        let entries
        try {
            entries = fs.readdirSync(dir, { withFileTypes: true })
        } catch (error) {
            return
        }
        for (const ent of entries) {
            const full = path.join(dir, ent.name)
            if (ent.isSymbolicLink()) continue
            if (ent.isDirectory()) walk(full)
            else if (ent.isFile()) {
                const text = fs.readFileSync(full)
                const leaked = text.includes(FILE_MARKER) || text.includes(ATTACKER_KEY)
                if (leaked && !realInside(storage, full)) {
                    assert.fail(`upload contents leaked outside storage at ${full}`)
                }
            }
        }
    }
    walk(home)
}

async function readMaybeStream(value) {
    if (!value) return Buffer.alloc(0)
    if (Buffer.isBuffer(value)) return value
    const chunks = []
    for await (const chunk of value) chunks.push(Buffer.from(chunk))
    return Buffer.concat(chunks)
}

async function listen(server) {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    return server.address().port
}

function request({ port, method, path: urlPath, headers, body }) {
    return new Promise((resolve, reject) => {
        const req = http.request(
            {
                hostname: '127.0.0.1',
                port,
                method,
                path: urlPath,
                headers: headers || {}
            },
            (res) => {
                const chunks = []
                res.on('data', (chunk) => chunks.push(chunk))
                res.on('end', () => {
                    resolve({ status: res.statusCode, body: Buffer.concat(chunks) })
                })
            }
        )
        req.setTimeout(15000, () => {
            req.destroy(new Error(`timeout ${method} ${urlPath}`))
        })
        req.on('error', reject)
        if (body) req.write(body)
        req.end()
    })
}

function postJson(port, urlPath, payload, headers) {
    const body = Buffer.from(JSON.stringify(payload))
    return request({
        port,
        method: 'POST',
        path: urlPath,
        headers: {
            'content-type': 'application/json',
            'content-length': body.length,
            ...(headers || {})
        },
        body
    })
}

function get(port, urlPath, headers) {
    return request({ port, method: 'GET', path: urlPath, headers, body: null })
}

describe('public prediction chatId path traversal', { concurrency: 1, timeout: 30000 }, () => {
    /** @type {import('http').Server} */
    let server
    let port

    before(async () => {
        const app = new App()
        await app.config()
        server = http.createServer(app.app)
        port = await listen(server)
    })

    after(async () => {
        if (server) await new Promise((resolve) => server.close(resolve))
        cleanupLayout()
    })

    test('anonymous prediction is allowlisted and a safe chatId is stored inside the storage root', async () => {
        const { storage } = useLayout()
        const denied = await get(port, '/api/v1/apikey')
        assert.equal(denied.status, 401)

        const response = await postJson(port, `/api/v1/prediction/${CHATFLOW_ID}`, {
            chatId: SAFE_CHAT_ID,
            question: 'hi',
            uploads: [upload('file', 'note.txt', FILE_MARKER)]
        })
        assert.notEqual(response.status, 401)
        const stored = path.join(storage, CHATFLOW_ID, SAFE_CHAT_ID, 'note.txt')
        assert.equal(fs.existsSync(stored), true)
        assert.equal(fs.readFileSync(stored, 'utf8'), FILE_MARKER)
        assert.equal(realInside(storage, stored), true)

        const tokenResponse = await postJson(port, `/api/v1/prediction/${CHATFLOW_ID}`, {
            chatId: SAFE_TOKEN,
            question: 'hi',
            uploads: [upload('file', 'token.txt', FILE_MARKER)]
        })
        assert.notEqual(tokenResponse.status, 401)
        const tokenStored = path.join(storage, CHATFLOW_ID, SAFE_TOKEN, 'token.txt')
        assert.equal(fs.readFileSync(tokenStored, 'utf8'), FILE_MARKER)
        cleanupLayout()
    })

    test('prediction chatId "../.." cannot replace the api key file or authorize a new bearer', async () => {
        const { home, storage } = useLayout()
        const apiPath = path.join(home, 'api.json')
        fs.writeFileSync(apiPath, keyFile(ORIGINAL_KEY, 'placeholder-original'))
        assert.equal(path.relative(path.join(storage, CHATFLOW_ID), home), '..' + path.sep + '..')

        const before = await get(port, '/api/v1/apikey', { authorization: `Bearer ${ORIGINAL_KEY}` })
        assert.equal(before.status, 200)

        await postJson(port, `/api/v1/prediction/${CHATFLOW_ID}`, {
            chatId: '../..',
            question: 'hi',
            uploads: [
                {
                    type: 'file',
                    name: 'api.json',
                    mime: 'text/plain',
                    data: dataUri(keyFile(ATTACKER_KEY, 'placeholder-attacker'))
                }
            ]
        })

        const attacker = await get(port, '/api/v1/apikey', { authorization: `Bearer ${ATTACKER_KEY}` })
        const original = await get(port, '/api/v1/apikey', { authorization: `Bearer ${ORIGINAL_KEY}` })
        assert.equal(attacker.status, 401)
        assert.equal(original.status, 200)
        const current = fs.readFileSync(apiPath, 'utf8')
        assert.equal(current.includes(ATTACKER_KEY), false)
        assert.equal(current.includes('placeholder-original'), true)
        assertNoOutsideWrite(home, storage)
        cleanupLayout()
    })

    test('overrideConfig.sessionId used as chatId cannot write outside storage', async () => {
        const { home, storage } = useLayout()
        const outside = path.join(home, 'session-escape')
        await postJson(port, `/api/v1/prediction/${CHATFLOW_ID}`, {
            question: 'hi',
            overrideConfig: { sessionId: relativeToChat(storage, outside) },
            uploads: [upload('file', 'note.txt', FILE_MARKER)]
        })
        assert.equal(fs.existsSync(outside), false)
        assertNoOutsideWrite(home, storage, [outside])
        cleanupLayout()
    })

    test('file:rag and audio uploads cannot write outside storage', async () => {
        const { home, storage } = useLayout()
        const ragDir = path.join(home, 'rag-escape')
        const audioDir = path.join(home, 'audio-escape')
        await postJson(port, `/api/v1/prediction/${CHATFLOW_ID}`, {
            chatId: relativeToChat(storage, ragDir),
            question: 'hi',
            uploads: [upload('file:rag', 'rag.txt', FILE_MARKER)]
        })
        await postJson(port, `/api/v1/prediction/${CHATFLOW_ID}`, {
            chatId: relativeToChat(storage, audioDir),
            question: 'hi',
            uploads: [upload('audio', 'clip.txt', FILE_MARKER, 'audio/webm')]
        })
        assert.equal(fs.existsSync(ragDir), false)
        assert.equal(fs.existsSync(audioDir), false)
        assertNoOutsideWrite(home, storage, [ragDir, audioDir])
        cleanupLayout()
    })

    test('a storage-prefix sibling and a symlink chat directory cannot receive the upload', async () => {
        const { home, storage } = useLayout()
        const sibling = path.join(home, 'storageEVIL')
        fs.mkdirSync(sibling)
        const outside = path.join(home, 'linked-outside')
        fs.mkdirSync(outside)
        const linkParent = path.join(storage, CHATFLOW_ID)
        fs.mkdirSync(linkParent, { recursive: true })
        fs.symlinkSync(outside, path.join(linkParent, 'link'))

        await postJson(port, `/api/v1/prediction/${CHATFLOW_ID}`, {
            chatId: relativeToChat(storage, sibling),
            question: 'hi',
            uploads: [upload('file', 'sibling.txt', FILE_MARKER)]
        })
        await postJson(port, `/api/v1/prediction/${CHATFLOW_ID}`, {
            chatId: 'link',
            question: 'hi',
            uploads: [upload('file', 'via-link.txt', FILE_MARKER)]
        })

        assert.equal(fs.existsSync(path.join(sibling, 'sibling.txt')), false)
        assert.equal(fs.existsSync(path.join(outside, 'via-link.txt')), false)
        assertNoOutsideWrite(home, storage, [path.join(sibling, 'sibling.txt'), path.join(outside, 'via-link.txt')])
        cleanupLayout()
    })

    test('a chatflow that requires an api key does not store the upload', async () => {
        const { home, storage } = useLayout()
        state.chatflow = publicChatflow({ apikeyid: 'configured-key-id' })
        const outside = path.join(home, 'auth-escape')
        const response = await postJson(port, `/api/v1/prediction/${CHATFLOW_ID}`, {
            chatId: relativeToChat(storage, outside),
            question: 'hi',
            uploads: [upload('file', 'note.txt', FILE_MARKER)]
        })
        assert.notEqual(response.status, 200)
        assert.equal(fs.existsSync(outside), false)
        assert.equal(fs.existsSync(path.join(storage, CHATFLOW_ID)), false)
        cleanupLayout()
    })

    test('an allowed-origin mismatch does not store the upload', async () => {
        const { home, storage } = useLayout()
        state.chatflow = publicChatflow({
            chatbotConfig: JSON.stringify({
                allowedOrigins: ['https://allowed.example'],
                allowedOriginsError: 'origin blocked'
            })
        })
        const outside = path.join(home, 'origin-escape')
        await postJson(
            port,
            `/api/v1/prediction/${CHATFLOW_ID}`,
            {
                chatId: relativeToChat(storage, outside),
                question: 'hi',
                uploads: [upload('file', 'note.txt', FILE_MARKER)]
            },
            { origin: 'https://evil.example' }
        )
        assert.equal(fs.existsSync(outside), false)
        cleanupLayout()
    })

    test('executeFlow writes the upload before flow execution and must not escape', async () => {
        const { home, storage } = useLayout()
        const outside = path.join(home, 'before-flow')
        let threw = false
        try {
            await executeFlow({
                componentNodes: {},
                incomingInput: {
                    question: 'hi',
                    uploads: [upload('file', 'note.txt', FILE_MARKER)]
                },
                chatflow: publicChatflow({ flowData: '{' }),
                chatId: relativeToChat(storage, outside),
                appDataSource: fakeApp.AppDataSource,
                telemetry: fakeApp.telemetry,
                cachePool: fakeApp.cachePool,
                sseStreamer: fakeApp.sseStreamer,
                baseURL: 'http://127.0.0.1',
                isInternal: false,
                files: [],
                signal: undefined
            })
        } catch (error) {
            threw = true
            assert.equal(fs.existsSync(outside), false, 'escape directory existed after executeFlow rejected the flow')
        }
        assert.equal(threw, true)
        assert.equal(fs.existsSync(path.join(outside, 'note.txt')), false)
        cleanupLayout()
    })

    test('storage helpers reject traversal, prefix siblings, and symlink directories', async () => {
        const { home, storage } = useLayout()
        const outside = path.join(home, 'helper-outside')
        fs.mkdirSync(outside)
        const canary = path.join(outside, 'canary.txt')
        fs.writeFileSync(canary, READ_MARKER)
        const sibling = path.join(home, 'storageEVIL')
        fs.mkdirSync(sibling)
        const linkParent = path.join(storage, CHATFLOW_ID)
        fs.mkdirSync(linkParent, { recursive: true })
        const linkOutside = path.join(home, 'helper-link')
        fs.mkdirSync(linkOutside)
        fs.symlinkSync(linkOutside, path.join(linkParent, 'link'))

        const traversals = [
            () => addSingleFileToStorage('text/plain', Buffer.from(FILE_MARKER), 'note.txt', CHATFLOW_ID, relativeToChat(storage, outside)),
            () => addArrayFilesToStorage('text/plain', Buffer.from(FILE_MARKER), 'note.txt', [], CHATFLOW_ID, relativeToChat(storage, outside)),
            () =>
                addBase64FilesToStorage(
                    `data:text/plain;base64,${Buffer.from(FILE_MARKER).toString('base64')},filename:note.txt`,
                    path.relative(storage, outside),
                    []
                ),
            () => addSingleFileToStorage('text/plain', Buffer.from(FILE_MARKER), 'sib.txt', CHATFLOW_ID, relativeToChat(storage, sibling)),
            () => addSingleFileToStorage('text/plain', Buffer.from(FILE_MARKER), 'link.txt', CHATFLOW_ID, 'link'),
            () => getFileFromStorage('canary.txt', CHATFLOW_ID, relativeToChat(storage, outside)),
            () => removeSpecificFileFromStorage(CHATFLOW_ID, relativeToChat(storage, outside), 'canary.txt'),
            () => removeFolderFromStorage(CHATFLOW_ID, relativeToChat(storage, outside))
        ]

        for (const attempt of traversals) {
            try {
                await attempt()
            } catch (error) {
                // rejection is the secure outcome when nothing was written or removed
            }
        }

        try {
            await removeFilesFromStorage(CHATFLOW_ID, relativeToChat(storage, outside))
        } catch (error) {
            // rejection is the secure outcome
        }
        await new Promise((resolve) => setTimeout(resolve, 400))

        assert.equal(fs.existsSync(canary), true)
        assert.equal(fs.readFileSync(canary, 'utf8'), READ_MARKER)
        assert.equal(fs.existsSync(path.join(sibling, 'sib.txt')), false)
        assert.equal(fs.existsSync(path.join(linkOutside, 'link.txt')), false)
        assert.equal(fs.existsSync(path.join(outside, 'note.txt')), false)
        assertNoOutsideWrite(home, storage)
        cleanupLayout()
    })

    test('public file reads cannot leave the storage root', async () => {
        const { home, storage } = useLayout()
        const outside = path.join(home, 'read-outside')
        fs.mkdirSync(outside)
        fs.writeFileSync(path.join(outside, 'secret.txt'), READ_MARKER)
        const sibling = path.join(home, 'storageEVIL')
        fs.mkdirSync(sibling)
        fs.writeFileSync(path.join(sibling, 'secret.txt'), READ_MARKER)
        const linkParent = path.join(storage, CHATFLOW_ID, SAFE_CHAT_ID)
        fs.mkdirSync(linkParent, { recursive: true })
        fs.symlinkSync(outside, path.join(linkParent, 'link'))
        fs.writeFileSync(path.join(storage, CHATFLOW_ID, SAFE_CHAT_ID, 'inside.txt'), 'INSIDE_OK')

        const inside = await get(
            port,
            `/api/v1/get-upload-file?chatflowId=${CHATFLOW_ID}&chatId=${SAFE_CHAT_ID}&fileName=inside.txt`
        )
        assert.equal(inside.body.toString().includes('INSIDE_OK'), true)

        const dotdot = await get(
            port,
            `/api/v1/get-upload-file?chatflowId=${encodeURIComponent(CHATFLOW_ID)}&chatId=${encodeURIComponent(
                relativeToChat(storage, outside)
            )}&fileName=secret.txt`
        )
        const siblingRead = await get(
            port,
            `/api/v1/get-upload-file?chatflowId=${encodeURIComponent(CHATFLOW_ID)}&chatId=${encodeURIComponent(
                relativeToChat(storage, sibling)
            )}&fileName=secret.txt`
        )
        const linkRead = await get(
            port,
            `/api/v1/get-upload-file?chatflowId=${CHATFLOW_ID}&chatId=${encodeURIComponent(`${SAFE_CHAT_ID}/link`)}&fileName=secret.txt`
        )
        const assistant = await postJson(port, '/api/v1/openai-assistants-file/download/', {
            chatflowId: CHATFLOW_ID,
            chatId: relativeToChat(storage, sibling),
            fileName: 'secret.txt'
        })

        for (const response of [dotdot, siblingRead, linkRead, assistant]) {
            assert.equal(response.body.includes(READ_MARKER), false)
        }

        let direct = Buffer.alloc(0)
        try {
            direct = await readMaybeStream(await streamStorageFile(CHATFLOW_ID, relativeToChat(storage, sibling), 'secret.txt'))
        } catch (error) {
            direct = Buffer.alloc(0)
        }
        assert.equal(direct.includes(READ_MARKER), false)
        cleanupLayout()
    })

    test('attachment uploads and a sanitized filename cannot leave storage', async () => {
        const { home, storage } = useLayout()
        const outside = path.join(home, 'attach-escape')
        const boundary = '----flowisetestboundary'
        const multipart = Buffer.from(
            `--${boundary}\r\n` +
                `Content-Disposition: form-data; name="files"; filename="note.txt"\r\n` +
                `Content-Type: text/plain\r\n\r\n` +
                `${FILE_MARKER}\r\n` +
                `--${boundary}--\r\n`
        )
        const encodedChat = encodeURIComponent(relativeToChat(storage, outside))
        await request({
            port,
            method: 'POST',
            path: `/api/v1/attachments/${CHATFLOW_ID}/${encodedChat}`,
            headers: {
                'content-type': `multipart/form-data; boundary=${boundary}`,
                'content-length': multipart.length
            },
            body: multipart
        })

        const uploadPath = path.join(home, 'upload-src.txt')
        fs.writeFileSync(uploadPath, FILE_MARKER)
        try {
            await createFileAttachment({
                params: { chatflowId: CHATFLOW_ID, chatId: relativeToChat(storage, outside) },
                body: {},
                files: [{ path: uploadPath, mimetype: 'text/plain', originalname: 'note.txt', size: FILE_MARKER.length }]
            })
        } catch (error) {
            // the file loader stub throws after the storage write
        }

        await postJson(port, `/api/v1/prediction/${CHATFLOW_ID}`, {
            chatId: SAFE_CHAT_ID,
            question: 'hi',
            uploads: [upload('file', '../../note.txt', FILE_MARKER)]
        })

        assert.equal(fs.existsSync(outside), false)
        assert.equal(fs.existsSync(path.join(home, 'note.txt')), false)
        const stored = path.join(storage, CHATFLOW_ID, SAFE_CHAT_ID, 'note.txt')
        assert.equal(fs.existsSync(stored), true)
        assertNoOutsideWrite(home, storage, [outside])
        cleanupLayout()
    })
})

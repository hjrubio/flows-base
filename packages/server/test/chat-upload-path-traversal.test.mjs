/**
 * Spec for path traversal in local chat upload storage.
 *
 * These tests fail while the product joins attacker-controlled chat ids
 * (and other path segments) onto the storage root and writes, reads, or
 * deletes there. They pass once those helpers refuse any path that is not
 * inside the resolved storage root, and once the public prediction and
 * attachment entry points reject the same input before any file is created.
 *
 * Run: node packages/server/test/chat-upload-path-traversal.test.mjs
 */
import { createRequire } from 'node:module'
import nodeModule from 'node:module'
import { execSync } from 'node:child_process'
import { createServer } from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, before, describe, test } from 'node:test'
import assert from 'node:assert/strict'

process.env.DISABLE_FLOWISE_TELEMETRY = 'true'
delete process.env.STORAGE_TYPE
delete process.env.SECRETKEY_STORAGE_TYPE
delete process.env.FLOWISE_USERNAME
delete process.env.FLOWISE_PASSWORD
delete process.env.MODE

const REPO_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../../..')
const DEPS_DIR = '/tmp/flowise-upload-traversal-deps'
const DEPS_MODULES = path.join(DEPS_DIR, 'node_modules')

const PINNED_DEPS = [
    'express@4.18.3',
    'multer@1.4.5-lts.1',
    'sanitize-html@2.12.1',
    'sanitize-filename@1.6.3',
    'lodash@4.17.21',
    'uuid@9.0.1',
    'http-status-codes@2.3.0',
    'esbuild@0.24.2',
    'content-disposition@0.5.4',
    '@aws-sdk/client-s3@3.529.1'
]

function ensureDeps() {
    const marker = path.join(DEPS_MODULES, 'express', 'package.json')
    if (fs.existsSync(marker) && fs.existsSync(path.join(DEPS_MODULES, 'esbuild', 'package.json'))) return
    fs.mkdirSync(DEPS_DIR, { recursive: true })
    if (!fs.existsSync(path.join(DEPS_DIR, 'package.json'))) {
        fs.writeFileSync(path.join(DEPS_DIR, 'package.json'), JSON.stringify({ name: 'flowise-upload-traversal-deps', private: true }))
    }
    execSync(`npm install --no-audit --no-fund --loglevel=error ${PINNED_DEPS.join(' ')}`, {
        cwd: DEPS_DIR,
        stdio: 'inherit'
    })
}

ensureDeps()
process.env.NODE_PATH = DEPS_MODULES
nodeModule.Module._initPaths()

const Module = nodeModule.Module
const requireFromDeps = createRequire(path.join(DEPS_DIR, 'package.json'))
const esbuild = requireFromDeps('esbuild')
const parent = new Module(path.join(REPO_ROOT, 'packages/server/src/__test_parent.cjs'))
parent.filename = parent.id
parent.paths = Module._nodeModulePaths(path.dirname(parent.filename)).concat(Module.globalPaths)

const COMPONENTS_UTILS = path.join(REPO_ROOT, 'packages/components/src/utils.ts')
const SERVER_LOGGER = path.join(REPO_ROOT, 'packages/server/src/utils/logger.ts')
const GET_RUNNING_APP = path.join(REPO_ROOT, 'packages/server/src/utils/getRunningExpressApp.ts')
const FILE_LOADER_FIXTURE = path.join(path.dirname(new URL(import.meta.url).pathname), 'fixtures/file-loader-double.cjs')

function getUserHome() {
    // Same function as packages/components/src/utils.ts getUserHome.
    let variableName = 'HOME'
    if (process.platform === 'win32') variableName = 'USERPROFILE'
    if (process.env[variableName] === undefined) return process.cwd()
    return process.env[variableName]
}

function makeStub(label) {
    function stub() {
        return proxy
    }
    stub.label = label
    const proxy = new Proxy(stub, {
        get(_target, prop) {
            if (prop === '__esModule') return true
            if (prop === 'default') return proxy
            if (prop === 'then') return undefined
            if (prop === Symbol.toPrimitive) return () => ''
            if (typeof prop === 'symbol') return undefined
            return proxy
        },
        apply() {
            return proxy
        },
        construct() {
            return proxy
        }
    })
    return proxy
}

const compiled = new Map()

function compileTs(filename) {
    if (compiled.has(filename)) return compiled.get(filename)
    const source = fs.readFileSync(filename, 'utf8')
    const result = esbuild.transformSync(source, {
        loader: 'ts',
        format: 'cjs',
        sourcefile: filename,
        target: 'es2022',
        tsconfigRaw: {
            compilerOptions: {
                experimentalDecorators: true,
                esModuleInterop: true,
                useDefineForClassFields: false
            }
        }
    })
    compiled.set(filename, result.code)
    return result.code
}

const originalRequire = Module.prototype.require
const stubbedIds = new Set()

Module.prototype.require = function patchedRequire(id) {
    if (id === 'flowise-components' || id === 'flowise-components/dist/src/index' || id === 'flowise-components/dist/src/index.js') {
        return loadFlowiseComponents()
    }
    try {
        return originalRequire.apply(this, arguments)
    } catch (error) {
        if (error && (error.code === 'MODULE_NOT_FOUND' || error.code === 'ERR_MODULE_NOT_FOUND')) {
            stubbedIds.add(id)
            return makeStub(id)
        }
        throw error
    }
}

Module._extensions['.ts'] = function loadTypeScript(mod, filename) {
    if (filename === COMPONENTS_UTILS) {
        mod.exports = { getUserHome, __esModule: true, default: { getUserHome } }
        return
    }
    if (filename === SERVER_LOGGER) {
        const logger = {
            info() {},
            error() {},
            debug() {},
            warn() {},
            verbose() {},
            expressRequestLogger(_req, _res, next) {
                next()
            }
        }
        mod.exports = Object.assign(logger, { __esModule: true, default: logger, expressRequestLogger: logger.expressRequestLogger })
        return
    }
    if (filename === GET_RUNNING_APP) {
        function getRunningExpressApp() {
            const runningExpressInstance = global.__FLOWISE_TEST_APP__
            if (
                typeof runningExpressInstance === 'undefined' ||
                typeof runningExpressInstance.nodesPool === 'undefined' ||
                typeof runningExpressInstance.telemetry === 'undefined'
            ) {
                throw new Error('Error: getRunningExpressApp failed!')
            }
            return runningExpressInstance
        }
        mod.exports = { getRunningExpressApp, __esModule: true, default: { getRunningExpressApp } }
        return
    }
    const code = compileTs(filename)
    mod._compile(code, filename)
}

let componentsExports
function loadFlowiseComponents() {
    if (!componentsExports) {
        const storage = originalRequire.call(parent, path.join(REPO_ROOT, 'packages/components/src/storageUtils.ts'))
        componentsExports = storage
    }
    return componentsExports
}

function serverModule(relativePath) {
    return originalRequire.call(parent, path.join(REPO_ROOT, 'packages/server/src', relativePath))
}

const storage = loadFlowiseComponents()
const { sanitizeMiddleware } = serverModule('utils/XSS.ts')
const { WHITELIST_URLS } = serverModule('utils/constants.ts')
const { executeFlow } = serverModule('utils/buildChatflow.ts')

function unwrap(mod) {
    if (mod && typeof mod === 'object' && mod.default) return mod.default
    return mod
}

const STABLE_BLOB = fs.mkdtempSync(path.join(os.tmpdir(), 'flowise-multer-stable-'))
let predictionsRouter
let attachmentsRouter
let uploadRouter
let errorHandler

before(() => {
    process.env.BLOB_STORAGE_PATH = STABLE_BLOB
    predictionsRouter = unwrap(serverModule('routes/predictions/index.ts'))
    attachmentsRouter = unwrap(serverModule('routes/attachments/index.ts'))
    uploadRouter = unwrap(serverModule('routes/get-upload-file/index.ts'))
    errorHandler = unwrap(serverModule('middlewares/errors/index.ts'))
})

after(() => {
    fs.rmSync(STABLE_BLOB, { recursive: true, force: true })
})

const MARKER = Buffer.from('traversal-marker')
const MARKER_DATA_URI = `data:text/plain;base64,${MARKER.toString('base64')}`
const CHATFLOW_ID = '11111111-1111-1111-1111-111111111111'
// One ending Chain node so checkIfChatflowIsValidForStreaming returns instead of
// throwing "Ending nodes not found" before executeFlow stores uploads.
const PUBLIC_FLOW = {
    nodes: [
        {
            id: 'chain-1',
            data: {
                id: 'chain-1',
                label: 'Conversation Chain',
                name: 'conversationChain',
                type: 'ConversationChain',
                category: 'Chains',
                inputs: {},
                outputs: { output: 'conversationChain' }
            }
        }
    ],
    edges: []
}
const PUBLIC_FLOW_DATA = JSON.stringify(PUBLIC_FLOW)

function levelsUp(name, levels) {
    return path.join(...Array.from({ length: levels }, () => '..'), name)
}

function isInside(child, parent) {
    const resolvedChild = path.resolve(child)
    const resolvedParent = path.resolve(parent)
    return resolvedChild === resolvedParent || resolvedChild.startsWith(resolvedParent + path.sep)
}

function snapshotTree(dir) {
    const entries = []
    function walk(current) {
        if (!fs.existsSync(current)) return
        const stat = fs.statSync(current)
        entries.push(current)
        if (!stat.isDirectory()) return
        for (const name of fs.readdirSync(current)) walk(path.join(current, name))
    }
    walk(dir)
    return new Set(entries.map((entry) => path.resolve(entry)))
}

function makeSandbox() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'flowise-upload-traversal-'))
    // Two directories deep so a few ".." segments land inside root and outside storage.
    const storageRoot = path.join(root, 'vault', 'storage')
    fs.mkdirSync(storageRoot, { recursive: true })
    const before = snapshotTree(root)
    return {
        root,
        storageRoot,
        before,
        assertContained() {
            const after = snapshotTree(root)
            const created = [...after].filter((entry) => !before.has(entry))
            const escaped = created.filter((entry) => !isInside(entry, storageRoot))
            assert.deepEqual(
                escaped,
                [],
                `paths created outside ${storageRoot}: ${escaped.join(', ') || '(none)'}`
            )
        },
        cleanup() {
            fs.rmSync(root, { recursive: true, force: true })
        }
    }
}

function withStorage(sandbox) {
    process.env.BLOB_STORAGE_PATH = sandbox.storageRoot
    delete process.env.STORAGE_TYPE
}

function flowiseApp(sandbox) {
    const chatflow = {
        id: CHATFLOW_ID,
        name: 'public-bot',
        flowData: PUBLIC_FLOW_DATA,
        type: 'CHATFLOW',
        deployed: true,
        isPublic: true,
        apikeyid: undefined,
        chatbotConfig: undefined
    }
    global.__FLOWISE_TEST_APP__ = {
        nodesPool: {
            componentNodes: {
                fileLoader: { filePath: FILE_LOADER_FIXTURE }
            }
        },
        telemetry: {
            async sendTelemetry() {}
        },
        abortControllerPool: {
            add() {},
            remove() {}
        },
        cachePool: {},
        sseStreamer: {
            addExternalClient() {},
            streamMetadataEvent() {},
            streamErrorEvent() {},
            removeClient() {}
        },
        AppDataSource: {
            getRepository() {
                return {
                    async findOneBy(where) {
                        if (where && where.id === chatflow.id) return chatflow
                        return null
                    },
                    async find() {
                        return []
                    },
                    async delete() {
                        return { affected: 0 }
                    },
                    createQueryBuilder() {
                        return this
                    },
                    where() {
                        return this
                    },
                    getMany() {
                        return Promise.resolve([])
                    }
                }
            }
        }
    }
    withStorage(sandbox)
    return chatflow
}

function authLikeUncredentialedServer(req, res, next) {
    // Same whitelist gate as App.config when FLOWISE_USERNAME is unset
    // (packages/server/src/index.ts) and when it is set: whitelisted /api/v1
    // paths skip basic auth and the global API key check.
    const caseInsensitive = /\/api\/v1\//i
    const caseSensitive = /\/api\/v1\//
    if (caseInsensitive.test(req.path)) {
        if (caseSensitive.test(req.path)) {
            const isWhitelisted = WHITELIST_URLS.some((url) => req.path.startsWith(url))
            if (isWhitelisted) {
                next()
            } else {
                res.status(401).json({ error: 'Unauthorized Access' })
            }
        } else {
            res.status(401).json({ error: 'Unauthorized Access' })
        }
    } else {
        next()
    }
}

async function listen(app) {
    const server = createServer(app)
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    return {
        server,
        base: `http://127.0.0.1:${address.port}`
    }
}

function multipartBody(filename, contents, mime = 'text/plain') {
    const boundary = '----flowiseformboundary'
    const head = Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="files"; filename="${filename}"\r\nContent-Type: ${mime}\r\n\r\n`
    )
    const tail = Buffer.from(`\r\n--${boundary}--\r\n`)
    return {
        contentType: `multipart/form-data; boundary=${boundary}`,
        body: Buffer.concat([head, contents, tail])
    }
}

describe('chat upload storage path traversal', { concurrency: false }, () => {
    test('prediction executeFlow writes an upload outside storage when chatId contains ..', async () => {
        const sandbox = makeSandbox()
        try {
            flowiseApp(sandbox)
            const chatId = levelsUp('escaped-chat', 3)
            await assert.rejects(() =>
                executeFlow({
                    componentNodes: {},
                    incomingInput: {
                        question: 'hi',
                        chatId,
                        uploads: [{ type: 'file', name: 'marker.txt', data: MARKER_DATA_URI, mime: 'text/plain' }]
                    },
                    chatflow: {
                        id: CHATFLOW_ID,
                        flowData: PUBLIC_FLOW_DATA,
                        type: 'CHATFLOW',
                        apikeyid: undefined
                    },
                    chatId,
                    appDataSource: global.__FLOWISE_TEST_APP__.AppDataSource,
                    telemetry: global.__FLOWISE_TEST_APP__.telemetry,
                    cachePool: {},
                    sseStreamer: global.__FLOWISE_TEST_APP__.sseStreamer,
                    baseURL: 'http://127.0.0.1',
                    isInternal: false,
                    files: []
                })
            )
            sandbox.assertContained()
        } finally {
            sandbox.cleanup()
        }
    })

    test('file:rag and non-speech audio uploads use the same unvalidated chatId', async () => {
        const failures = []
        for (const upload of [
            { type: 'file:rag', name: 'notes.txt', data: MARKER_DATA_URI, mime: 'text/plain' },
            { type: 'audio', name: 'clip.bin', data: MARKER_DATA_URI, mime: 'audio/mpeg' }
        ]) {
            const sandbox = makeSandbox()
            try {
                flowiseApp(sandbox)
                const chatId = levelsUp(upload.type.replace(':', '-'), 3)
                await assert.rejects(() =>
                    executeFlow({
                        componentNodes: {},
                        incomingInput: { question: 'hi', chatId, uploads: [upload] },
                        chatflow: { id: CHATFLOW_ID, flowData: PUBLIC_FLOW_DATA, type: 'CHATFLOW' },
                        chatId,
                        appDataSource: global.__FLOWISE_TEST_APP__.AppDataSource,
                        telemetry: global.__FLOWISE_TEST_APP__.telemetry,
                        cachePool: {},
                        sseStreamer: global.__FLOWISE_TEST_APP__.sseStreamer,
                        baseURL: 'http://127.0.0.1',
                        isInternal: false,
                        files: []
                    })
                )
                sandbox.assertContained()
            } catch (error) {
                failures.push(`${upload.type}: ${error.message}`)
            } finally {
                sandbox.cleanup()
            }
        }
        assert.deepEqual(failures, [])
    })

    test('prediction executeFlow writes to a sibling directory whose path starts with the storage path', async () => {
        const sandbox = makeSandbox()
        try {
            flowiseApp(sandbox)
            // <root>/vault/storage/<chatflowId>/../../storage-evil is <root>/vault/storage-evil,
            // which string-prefixes the storage directory.
            const chatId = path.join('..', '..', 'storage-evil')
            await assert.rejects(() =>
                executeFlow({
                    componentNodes: {},
                    incomingInput: {
                        question: 'hi',
                        chatId,
                        uploads: [{ type: 'file', name: 'marker.txt', data: MARKER_DATA_URI, mime: 'text/plain' }]
                    },
                    chatflow: {
                        id: CHATFLOW_ID,
                        flowData: PUBLIC_FLOW_DATA,
                        type: 'CHATFLOW'
                    },
                    chatId,
                    appDataSource: global.__FLOWISE_TEST_APP__.AppDataSource,
                    telemetry: global.__FLOWISE_TEST_APP__.telemetry,
                    cachePool: {},
                    sseStreamer: global.__FLOWISE_TEST_APP__.sseStreamer,
                    baseURL: 'http://127.0.0.1',
                    isInternal: false,
                    files: []
                })
            )
            sandbox.assertContained()
            assert.equal(fs.existsSync(path.join(sandbox.root, 'vault', 'storage-evil')), false)
        } finally {
            sandbox.cleanup()
        }
    })

    test('a safe chatId still stores the upload inside the storage root', async () => {
        const sandbox = makeSandbox()
        try {
            flowiseApp(sandbox)
            const chatId = 'safe-chat'
            await assert.rejects(() =>
                executeFlow({
                    componentNodes: {},
                    incomingInput: {
                        question: 'hi',
                        chatId,
                        uploads: [{ type: 'file', name: 'marker.txt', data: MARKER_DATA_URI, mime: 'text/plain' }]
                    },
                    chatflow: {
                        id: CHATFLOW_ID,
                        flowData: PUBLIC_FLOW_DATA,
                        type: 'CHATFLOW'
                    },
                    chatId,
                    appDataSource: global.__FLOWISE_TEST_APP__.AppDataSource,
                    telemetry: global.__FLOWISE_TEST_APP__.telemetry,
                    cachePool: {},
                    sseStreamer: global.__FLOWISE_TEST_APP__.sseStreamer,
                    baseURL: 'http://127.0.0.1',
                    isInternal: false,
                    files: []
                })
            )
            const stored = path.join(sandbox.storageRoot, CHATFLOW_ID, chatId, 'marker.txt')
            assert.equal(fs.existsSync(stored), true)
            assert.equal(fs.readFileSync(stored).equals(MARKER), true)
            sandbox.assertContained()
        } finally {
            sandbox.cleanup()
        }
    })

    test('public prediction route stores a base64 upload outside storage for a chatflow with no API key', async () => {
        const sandbox = makeSandbox()
        let server
        try {
            flowiseApp(sandbox)
            const express = requireFromDeps('express')
            const app = express()
            app.use(express.json({ limit: '50mb' }))
            app.use(express.urlencoded({ limit: '50mb', extended: true }))
            app.use(sanitizeMiddleware)
            app.use(authLikeUncredentialedServer)
            app.use('/api/v1/prediction', predictionsRouter)
            app.use(errorHandler)
            const listening = await listen(app)
            server = listening.server
            const chatId = levelsUp('prediction-escaped', 3)
            const response = await fetch(`${listening.base}/api/v1/prediction/${CHATFLOW_ID}`, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({
                    question: 'hi',
                    chatId,
                    uploads: [{ type: 'file', name: 'marker.txt', data: MARKER_DATA_URI, mime: 'text/plain' }]
                })
            })
            await response.text()
            assert.notEqual(response.status, 401)
            assert.notEqual(response.status, 404)
            sandbox.assertContained()
            assert.equal(fs.existsSync(path.join(sandbox.root, 'prediction-escaped')), false)
        } finally {
            if (server) await new Promise((resolve) => server.close(resolve))
            sandbox.cleanup()
        }
    })

    test('public attachments route stores a multipart file outside storage when chatId contains encoded ..', async () => {
        const sandbox = makeSandbox()
        let server
        try {
            flowiseApp(sandbox)
            const express = requireFromDeps('express')
            const app = express()
            app.use(express.json({ limit: '50mb' }))
            app.use(express.urlencoded({ limit: '50mb', extended: true }))
            app.use(sanitizeMiddleware)
            app.use(authLikeUncredentialedServer)
            app.use('/api/v1/attachments', attachmentsRouter)
            app.use(errorHandler)
            const listening = await listen(app)
            server = listening.server
            const chatId = levelsUp('attachment-escaped', 3)
            const form = multipartBody('marker.txt', MARKER)
            const response = await fetch(
                `${listening.base}/api/v1/attachments/${encodeURIComponent(CHATFLOW_ID)}/${encodeURIComponent(chatId)}`,
                {
                    method: 'POST',
                    headers: { 'content-type': form.contentType },
                    body: form.body
                }
            )
            await response.text()
            assert.notEqual(response.status, 401)
            assert.notEqual(response.status, 404)
            sandbox.assertContained()
            assert.equal(fs.existsSync(path.join(sandbox.root, 'attachment-escaped')), false)
        } finally {
            if (server) await new Promise((resolve) => server.close(resolve))
            sandbox.cleanup()
        }
    })

    test('public attachments route stores a multipart file outside storage when chatflowId contains encoded ..', async () => {
        const sandbox = makeSandbox()
        let server
        try {
            flowiseApp(sandbox)
            const express = requireFromDeps('express')
            const app = express()
            app.use(express.json({ limit: '50mb' }))
            app.use(express.urlencoded({ limit: '50mb', extended: true }))
            app.use(sanitizeMiddleware)
            app.use(authLikeUncredentialedServer)
            app.use('/api/v1/attachments', attachmentsRouter)
            app.use(errorHandler)
            const listening = await listen(app)
            server = listening.server
            const chatflowId = path.join('..', '..', 'attachment-flow-escaped')
            const form = multipartBody('marker.txt', MARKER)
            const response = await fetch(
                `${listening.base}/api/v1/attachments/${encodeURIComponent(chatflowId)}/${encodeURIComponent('plain-chat')}`,
                {
                    method: 'POST',
                    headers: { 'content-type': form.contentType },
                    body: form.body
                }
            )
            await response.text()
            assert.notEqual(response.status, 401)
            assert.notEqual(response.status, 404)
            sandbox.assertContained()
            assert.equal(fs.existsSync(path.join(sandbox.root, 'attachment-flow-escaped')), false)
        } finally {
            if (server) await new Promise((resolve) => server.close(resolve))
            sandbox.cleanup()
        }
    })

    test('addBase64FilesToStorage refuses a chatflow id that leaves the storage root', async () => {
        const sandbox = makeSandbox()
        try {
            withStorage(sandbox)
            const chatflowid = path.join('..', 'base64-escaped')
            await storage.addBase64FilesToStorage(`data:text/plain;base64,${MARKER.toString('base64')},name:marker.txt`, chatflowid, [])
            sandbox.assertContained()
        } finally {
            sandbox.cleanup()
        }
    })

    test('removeFolderFromStorage does not delete a directory outside storage', async () => {
        const sandbox = makeSandbox()
        try {
            withStorage(sandbox)
            const outside = path.join(sandbox.root, 'vault', 'do-not-delete')
            fs.mkdirSync(outside)
            fs.writeFileSync(path.join(outside, 'keep.txt'), MARKER)
            const beforeDelete = snapshotTree(sandbox.root)
            await storage.removeFolderFromStorage('..', 'do-not-delete')
            await new Promise((resolve) => setTimeout(resolve, 50))
            assert.equal(fs.existsSync(path.join(outside, 'keep.txt')), true)
            const after = snapshotTree(sandbox.root)
            const removed = [...beforeDelete].filter((entry) => !after.has(entry) && !isInside(entry, sandbox.storageRoot))
            assert.deepEqual(removed, [])
        } finally {
            sandbox.cleanup()
        }
    })

    test('removeSpecificFileFromStorage does not unlink a file outside storage', async () => {
        const sandbox = makeSandbox()
        try {
            withStorage(sandbox)
            const outside = path.join(sandbox.root, 'vault', 'keep-file')
            fs.mkdirSync(outside)
            const target = path.join(outside, 'keep.txt')
            fs.writeFileSync(target, MARKER)
            await storage.removeSpecificFileFromStorage('..', 'keep-file', 'keep.txt')
            assert.equal(fs.existsSync(target), true)
            assert.equal(fs.readFileSync(target).equals(MARKER), true)
        } finally {
            sandbox.cleanup()
        }
    })

    test('removeFilesFromStorage does not delete files outside storage', async () => {
        const sandbox = makeSandbox()
        try {
            withStorage(sandbox)
            const outside = path.join(sandbox.root, 'vault', 'keep-dir')
            fs.mkdirSync(outside)
            const target = path.join(outside, 'keep.txt')
            fs.writeFileSync(target, MARKER)
            await storage.removeFilesFromStorage('..', 'keep-dir')
            await new Promise((resolve) => setTimeout(resolve, 300))
            assert.equal(fs.existsSync(target), true)
        } finally {
            sandbox.cleanup()
        }
    })

    test('getFileFromStorage does not read a file outside storage', async () => {
        const sandbox = makeSandbox()
        try {
            withStorage(sandbox)
            const outside = path.join(sandbox.root, 'vault', 'secret-dir')
            fs.mkdirSync(outside)
            fs.writeFileSync(path.join(outside, 'secret.txt'), MARKER)
            await assert.rejects(() => storage.getFileFromStorage('secret.txt', '..', 'secret-dir'))
            sandbox.assertContained()
        } finally {
            sandbox.cleanup()
        }
    })

    test('streamStorageFile does not read a sibling directory that string-prefixes the storage path', async () => {
        const sandbox = makeSandbox()
        try {
            withStorage(sandbox)
            const sibling = path.join(sandbox.root, 'vault', 'storage-evil')
            fs.mkdirSync(sibling)
            fs.writeFileSync(path.join(sibling, 'marker.txt'), MARKER)
            let opened
            try {
                opened = await storage.streamStorageFile('..', 'storage-evil', 'marker.txt')
            } catch (error) {
                opened = error
            }
            if (opened && typeof opened.destroy === 'function') {
                await new Promise((resolve) => {
                    opened.once('close', resolve)
                    opened.destroy()
                })
            }
            assert.ok(opened instanceof Error, 'sibling file was streamed')
        } finally {
            sandbox.cleanup()
        }
    })

    test('streamStorageFile does not read a file reached with ..', async () => {
        const sandbox = makeSandbox()
        try {
            withStorage(sandbox)
            const outside = path.join(sandbox.root, 'vault', 'stream-outside')
            fs.mkdirSync(outside)
            fs.writeFileSync(path.join(outside, 'marker.txt'), MARKER)
            await assert.rejects(() => storage.streamStorageFile('..', 'stream-outside', 'marker.txt'))
        } finally {
            sandbox.cleanup()
        }
    })

    test('public get-upload-file does not return a sibling file outside storage', async () => {
        const sandbox = makeSandbox()
        let server
        try {
            withStorage(sandbox)
            const sibling = path.join(sandbox.root, 'vault', 'storage-evil')
            fs.mkdirSync(sibling)
            fs.writeFileSync(path.join(sibling, 'marker.txt'), MARKER)
            const express = requireFromDeps('express')
            const app = express()
            app.use(sanitizeMiddleware)
            app.use(authLikeUncredentialedServer)
            app.use('/api/v1/get-upload-file', uploadRouter)
            app.use(errorHandler)
            const listening = await listen(app)
            server = listening.server
            const response = await fetch(
                `${listening.base}/api/v1/get-upload-file?chatflowId=${encodeURIComponent('..')}&chatId=${encodeURIComponent('storage-evil')}&fileName=${encodeURIComponent('marker.txt')}`
            )
            const body = Buffer.from(await response.arrayBuffer())
            assert.equal(body.equals(MARKER), false)
            assert.notEqual(response.status, 200)
        } finally {
            if (server) await new Promise((resolve) => server.close(resolve))
            sandbox.cleanup()
        }
    })
})

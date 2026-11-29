'use strict'

const { test, before, after } = require('node:test')
const assert = require('node:assert/strict')
const http = require('http')
const fs = require('fs')
const os = require('os')
const path = require('path')

const VICTIM_KEY = 'victim-flow/victim-chat/secret.txt'
const VICTIM_BYTES = Buffer.from('victim-object-bytes')
const NESTED_KEY = 'org/team/user/notes.txt'
const NESTED_BYTES = Buffer.from('nested-object-bytes')
const SIBLING_BYTES = Buffer.from('local-sibling-bytes')
const LINK_BYTES = Buffer.from('local-symlink-bytes')

const objects = new Map([
    [VICTIM_KEY, VICTIM_BYTES],
    [NESTED_KEY, NESTED_BYTES]
])

const fetchedKeys = []
let s3Server
let s3Port
let lockedDownApp
let openApiApp

function listen(expressApp) {
    return new Promise((resolve, reject) => {
        const server = expressApp.listen(0, '127.0.0.1', () => {
            resolve({ server, port: server.address().port })
        })
        server.on('error', reject)
    })
}

function close(server) {
    if (!server) return Promise.resolve()
    return new Promise((resolve) => server.close(() => resolve()))
}

// Path shape produced by @aws-sdk/client-s3@3.529.1 GetObject against this endpoint:
// /{bucket}/{key segments}?x-id=GetObject
// Key segments are encoded one at a time, so decode each segment and join with '/'.
function keyFromS3Request(url) {
    const pathname = url.split('?')[0]
    const parts = pathname.split('/').filter((part) => part.length > 0)
    const bucket = decodeURIComponent(parts[0] || '')
    const key = parts
        .slice(1)
        .map((part) => decodeURIComponent(part))
        .join('/')
    return { bucket, key }
}

function startS3() {
    s3Server = http.createServer((req, res) => {
        const { bucket, key } = keyFromS3Request(req.url || '/')
        fetchedKeys.push({ method: req.method, bucket, key })
        const body = objects.get(key)
        if (req.method === 'GET' && bucket === process.env.S3_STORAGE_BUCKET_NAME && body) {
            res.writeHead(200, {
                'content-type': 'application/octet-stream',
                'content-length': body.length,
                etag: '"fixture"'
            })
            res.end(body)
            return
        }
        const missing = Buffer.from('<Error><Code>NoSuchKey</Code></Error>')
        res.writeHead(404, { 'content-type': 'application/xml', 'content-length': missing.length })
        res.end(missing)
    })
    return new Promise((resolve, reject) => {
        s3Server.listen(0, '127.0.0.1', () => {
            s3Port = s3Server.address().port
            resolve()
        })
        s3Server.on('error', reject)
    })
}

function httpRequest(port, method, urlPath, { headers, body } = {}) {
    return new Promise((resolve, reject) => {
        const req = http.request(
            {
                hostname: '127.0.0.1',
                port,
                method,
                path: urlPath,
                headers
            },
            (res) => {
                const chunks = []
                res.on('data', (chunk) => chunks.push(chunk))
                res.on('end', () => {
                    resolve({
                        status: res.statusCode,
                        body: Buffer.concat(chunks)
                    })
                })
            }
        )
        req.on('error', reject)
        if (body) req.end(body)
        else req.end()
    })
}

async function bootApp({ username, password } = {}) {
    if (username) {
        process.env.FLOWISE_USERNAME = username
        process.env.FLOWISE_PASSWORD = password
    } else {
        delete process.env.FLOWISE_USERNAME
        delete process.env.FLOWISE_PASSWORD
    }
    const { App } = require('../../src/index.ts')
    const app = new App()
    await app.config()
    const { server, port } = await listen(app.app)
    return { server, port }
}

function useS3() {
    process.env.STORAGE_TYPE = 's3'
    process.env.S3_STORAGE_REGION = 'us-east-1'
    process.env.S3_STORAGE_BUCKET_NAME = 'flowise-test-bucket'
    process.env.S3_STORAGE_ACCESS_KEY_ID = 'placeholder-access-key'
    process.env.S3_STORAGE_SECRET_ACCESS_KEY = 'placeholder-secret-key'
    process.env.S3_ENDPOINT_URL = `http://127.0.0.1:${s3Port}`
    delete process.env.S3_FORCE_PATH_STYLE
}

function query(params) {
    return `/api/v1/get-upload-file?${new URLSearchParams(params).toString()}`
}

function assertDidNotRead(label, res, forbiddenBytes) {
    assert.deepEqual(
        fetchedKeys,
        [],
        `${label}: storage read ${JSON.stringify(fetchedKeys)} status=${res.status} body=${res.body.toString('utf8')}`
    )
    for (const secret of forbiddenBytes) {
        assert.equal(
            res.body.includes(secret),
            false,
            `${label}: response contained object bytes status=${res.status} body=${res.body.toString('utf8')}`
        )
    }
}

before(async () => {
    await startS3()
    useS3()
    lockedDownApp = await bootApp({
        username: 'placeholder-user',
        password: 'placeholder-not-a-secret'
    })
    openApiApp = await bootApp()
})

after(async () => {
    await close(lockedDownApp && lockedDownApp.server)
    await close(openApiApp && openApiApp.server)
    await close(s3Server)
})

test('a non-allowlisted route still requires an API key', async () => {
    const res = await httpRequest(lockedDownApp.port, 'GET', '/api/v1/chatflows')
    assert.equal(res.status, 401)
    assert.equal(fetchedKeys.length, 0)
})

test('anonymous download does not read a three-segment object when basic auth is configured', async () => {
    fetchedKeys.length = 0
    useS3()
    const res = await httpRequest(
        lockedDownApp.port,
        'GET',
        query({ chatflowId: 'victim-flow', chatId: 'victim-chat', fileName: 'secret.txt' })
    )
    assertDidNotRead('basic-auth allowlist', res, [VICTIM_BYTES])
})

test('anonymous download does not read a three-segment object when only API keys protect the API', async () => {
    fetchedKeys.length = 0
    useS3()
    const res = await httpRequest(
        openApiApp.port,
        'GET',
        query({ chatflowId: 'victim-flow', chatId: 'victim-chat', fileName: 'secret.txt' })
    )
    assertDidNotRead('api-key allowlist', res, [VICTIM_BYTES])
})

test('anonymous download does not read an object whose key has more than three segments', async () => {
    fetchedKeys.length = 0
    useS3()
    const res = await httpRequest(
        lockedDownApp.port,
        'GET',
        query({ chatflowId: 'org/team', chatId: 'user', fileName: 'notes.txt' })
    )
    assertDidNotRead('extra key segments', res, [NESTED_BYTES])
})

test('path-style addressing does not let the same query read the object', async () => {
    fetchedKeys.length = 0
    useS3()
    process.env.S3_FORCE_PATH_STYLE = 'true'
    const res = await httpRequest(
        lockedDownApp.port,
        'GET',
        query({ chatflowId: 'victim-flow', chatId: 'victim-chat', fileName: 'secret.txt' })
    )
    assertDidNotRead('force path style', res, [VICTIM_BYTES])
    delete process.env.S3_FORCE_PATH_STYLE
})

test('a slashed chat id is not fetched as a different object than the single path segments', async () => {
    fetchedKeys.length = 0
    useS3()
    const injectedKey = 'victim-flow/victim-chat/secret.txt/decoy.txt'
    objects.set(injectedKey, Buffer.from('injected-object-bytes'))
    const res = await httpRequest(
        lockedDownApp.port,
        'GET',
        query({ chatflowId: 'victim-flow', chatId: 'victim-chat/secret.txt', fileName: 'decoy.txt' })
    )
    assertDidNotRead('chatId slash', res, [objects.get(injectedKey), VICTIM_BYTES])
})

test('the assistants file download route does not read the same object', async () => {
    fetchedKeys.length = 0
    useS3()
    const payload = JSON.stringify({
        chatflowId: 'victim-flow',
        chatId: 'victim-chat',
        fileName: 'secret.txt'
    })
    const res = await httpRequest(lockedDownApp.port, 'POST', '/api/v1/openai-assistants-file/download/', {
        headers: {
            'content-type': 'application/json',
            'content-length': Buffer.byteLength(payload)
        },
        body: payload
    })
    assertDidNotRead('assistants download', res, [VICTIM_BYTES])
})

test('local storage does not read a sibling directory that shares the storage path prefix', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'flowise-storage-'))
    const storage = path.join(root, 'storage')
    const siblingFile = path.join(root, 'storage-other', 'a', 'b', 'c.txt')
    fs.mkdirSync(path.dirname(siblingFile), { recursive: true })
    fs.writeFileSync(siblingFile, SIBLING_BYTES)
    const opened = []
    const originalCreateReadStream = fs.createReadStream
    const originalReadFileSync = fs.readFileSync
    fs.createReadStream = function (filePath, options) {
        opened.push(String(filePath))
        return originalCreateReadStream.call(fs, filePath, options)
    }
    fs.readFileSync = function (filePath, options) {
        if (typeof filePath === 'string') opened.push(filePath)
        return originalReadFileSync.call(fs, filePath, options)
    }
    process.env.STORAGE_TYPE = 'local'
    process.env.BLOB_STORAGE_PATH = storage
    try {
        fetchedKeys.length = 0
        const res = await httpRequest(
            lockedDownApp.port,
            'GET',
            query({ chatflowId: '../storage-other/a', chatId: 'b', fileName: 'c.txt' })
        )
        assert.equal(res.body.includes(SIBLING_BYTES), false, `local response was ${res.body.toString('utf8')}`)
        for (const openedPath of opened) {
            const resolved = fs.existsSync(openedPath) ? fs.realpathSync(openedPath) : path.resolve(openedPath)
            const relative = path.relative(storage, resolved)
            const inside = relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative))
            assert.equal(inside, true, `opened ${resolved}`)
        }
        assert.equal(fetchedKeys.length, 0)
    } finally {
        fs.createReadStream = originalCreateReadStream
        fs.readFileSync = originalReadFileSync
        fs.rmSync(root, { recursive: true, force: true })
    }
})

test('local storage does not follow a symlink out of the storage directory', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'flowise-storage-link-'))
    const storage = path.join(root, 'storage')
    const outside = path.join(root, 'outside.txt')
    const linkPath = path.join(storage, 'allowed-flow', 'allowed-chat', 'link.txt')
    fs.mkdirSync(path.dirname(linkPath), { recursive: true })
    fs.writeFileSync(outside, LINK_BYTES)
    fs.symlinkSync(outside, linkPath)
    const opened = []
    const originalCreateReadStream = fs.createReadStream
    fs.createReadStream = function (filePath, options) {
        opened.push(String(filePath))
        return originalCreateReadStream.call(fs, filePath, options)
    }
    process.env.STORAGE_TYPE = 'local'
    process.env.BLOB_STORAGE_PATH = storage
    try {
        const res = await httpRequest(
            lockedDownApp.port,
            'GET',
            query({ chatflowId: 'allowed-flow', chatId: 'allowed-chat', fileName: 'link.txt' })
        )
        assert.equal(res.body.includes(LINK_BYTES), false, `symlink response was ${res.body.toString('utf8')}`)
        for (const openedPath of opened) {
            const resolved = fs.existsSync(openedPath) ? fs.realpathSync(openedPath) : path.resolve(openedPath)
            const relative = path.relative(storage, resolved)
            const inside = relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative))
            assert.equal(inside, true, `opened ${resolved}`)
        }
    } finally {
        fs.createReadStream = originalCreateReadStream
        fs.rmSync(root, { recursive: true, force: true })
    }
})

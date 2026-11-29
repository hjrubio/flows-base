'use strict'

/**
 * Spec for the unauthenticated public chatbot-config read.
 *
 * These tests exercise GET /api/v1/public-chatbotConfig/:id against the real
 * server. They fail while an unpublished chatflow's chatbotConfig, including
 * postProcessing.customFunction, is returned without credentials.
 *
 * Operations considered and not given their own disclosure assertion:
 * - GET /api/v1/chatflows-streaming/:id and GET /api/v1/chatflows-uploads/:id
 *   are allowlisted and do not check isPublic, but they return only streaming
 *   or upload booleans, not chatbotConfig.
 * - GET /api/v1/public-chatflows/:id checks isPublic before returning the row.
 *   That refusal is asserted below. The published row still includes the stored
 *   chatbotConfig string; stripping it is outside this missing-authorization bug.
 */

const assert = require('node:assert/strict')
const { describe, test, before, after } = require('node:test')
const http = require('node:http')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { spawn } = require('node:child_process')

const SERVER_ROOT = path.resolve(__dirname, '../..')
const HARNESS = path.join(__dirname, 'unpublished-chatbot-config.harness.js')
const DIST_INDEX = path.join(SERVER_ROOT, 'dist', 'index.js')

const MARKERS = ['FN_SRC_UNPUBLISHED', 'FN_SRC_NEVER', 'FN_SRC_PUBLISHED', 'FN_SRC_OTHER']

function delay(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms))
}

function freePort() {
    return new Promise((resolve, reject) => {
        const server = http.createServer()
        server.on('error', reject)
        server.listen(0, '127.0.0.1', () => {
            const address = server.address()
            const port = typeof address === 'object' && address ? address.port : 0
            server.close(() => resolve(port))
        })
    })
}

function request(port, requestPath) {
    return new Promise((resolve, reject) => {
        const req = http.request(
            {
                hostname: '127.0.0.1',
                port,
                path: requestPath,
                method: 'GET',
                headers: {}
            },
            (res) => {
                const chunks = []
                res.on('data', (chunk) => chunks.push(chunk))
                res.on('end', () => {
                    resolve({
                        status: res.statusCode,
                        body: Buffer.concat(chunks).toString('utf8')
                    })
                })
            }
        )
        req.on('error', reject)
        req.end()
    })
}

function assertNoMarkers(body, label) {
    for (const marker of MARKERS) {
        assert.equal(body.includes(marker), false, `${label} disclosed post-processing source`)
    }
}

function assertRefused(response, label) {
    assertNoMarkers(response.body, label)
    assert.equal(response.body.includes('THEME_UNPUBLISHED'), false, `${label} disclosed an unpublished theme`)
    assert.equal(response.body.includes('THEME_NEVER'), false, `${label} disclosed an unpublished theme`)
    assert.ok(response.status === 401 || response.status === 404, `${label} returned HTTP ${response.status}`)
}

async function waitForReady(readyFile, child) {
    const started = Date.now()
    let stderr = ''
    child.stderr.on('data', (chunk) => {
        stderr += chunk.toString()
        if (stderr.length > 4000) stderr = stderr.slice(-4000)
    })
    while (Date.now() - started < 120000) {
        if (fs.existsSync(readyFile)) {
            const ready = JSON.parse(fs.readFileSync(readyFile, 'utf8'))
            if (ready.error) throw new Error(ready.error)
            return ready
        }
        if (child.exitCode !== null) {
            throw new Error(`harness exited ${child.exitCode}`)
        }
        await delay(100)
    }
    throw new Error('timed out waiting for the server')
}

async function stopChild(child, resultFile) {
    if (child.exitCode !== null) return { mutated: true }
    child.kill('SIGTERM')
    const started = Date.now()
    while (Date.now() - started < 10000) {
        if (fs.existsSync(resultFile)) {
            return JSON.parse(fs.readFileSync(resultFile, 'utf8'))
        }
        if (child.exitCode !== null) break
        await delay(50)
    }
    child.kill('SIGKILL')
    return { mutated: true }
}

function startHarness(env) {
    const child = spawn(process.execPath, [HARNESS], {
        cwd: SERVER_ROOT,
        env,
        stdio: ['ignore', 'ignore', 'pipe']
    })
    return child
}

function baseEnv(tmp, port) {
    return {
        ...process.env,
        HOST: '127.0.0.1',
        PORT: String(port),
        DATABASE_TYPE: 'sqlite',
        DATABASE_PATH: path.join(tmp, 'db'),
        APIKEY_PATH: path.join(tmp, 'keys'),
        APIKEY_STORAGE_TYPE: 'json',
        SECRETKEY_PATH: path.join(tmp, 'secret'),
        LOG_PATH: path.join(tmp, 'logs'),
        FLOWISE_SECRETKEY_OVERWRITE: 'test-only-encryption-key-placeholder',
        DISABLE_FLOWISE_TELEMETRY: 'true',
        MODE: '',
        HARNESS_READY_FILE: path.join(tmp, 'ready.json'),
        HARNESS_RESULT_FILE: path.join(tmp, 'result.json')
    }
}

function describeAuthMode(title, extraEnv) {
    describe(title, () => {
        let tmp
        let child
        let ready

        before(async () => {
            assert.equal(fs.existsSync(DIST_INDEX), true, 'compile the server before running this test (tsc -p packages/server)')
            tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'flowise-chatbot-config-'))
            for (const name of ['db', 'keys', 'secret', 'logs']) {
                fs.mkdirSync(path.join(tmp, name))
            }
            const port = await freePort()
            const env = { ...baseEnv(tmp, port), ...extraEnv }
            delete env.FLOWISE_USERNAME
            delete env.FLOWISE_PASSWORD
            Object.assign(env, extraEnv)
            child = startHarness(env)
            ready = await waitForReady(env.HARNESS_READY_FILE, child)
            assert.equal(ready.flags.unpublished, false)
            assert.equal(ready.flags.neverPublished, null)
        })

        after(async () => {
            if (!child) return
            const result = await stopChild(child, path.join(tmp, 'result.json'))
            fs.rmSync(tmp, { recursive: true, force: true })
            assert.equal(result.mutated, false, 'chatbot config read changed the stored chatflow')
        })

        test('unpublished chatflow config is not returned without credentials', async () => {
            const response = await request(ready.port, `/api/v1/public-chatbotConfig/${ready.ids.unpublished}`)
            assertRefused(response, 'unpublished public-chatbotConfig')
        })

        test('chatflow that was never published does not return config without credentials', async () => {
            const response = await request(ready.port, `/api/v1/public-chatbotConfig/${ready.ids.neverPublished}`)
            assertRefused(response, 'never-published public-chatbotConfig')
        })

        test('published config returns that flow theme and upload settings without post-processing source', async () => {
            const response = await request(ready.port, `/api/v1/public-chatbotConfig/${ready.ids.published}`)
            assert.equal(response.status, 200, `published public-chatbotConfig returned HTTP ${response.status}`)
            assertNoMarkers(response.body, 'published public-chatbotConfig')
            const parsed = JSON.parse(response.body)
            assert.equal(parsed.title, 'THEME_PUBLISHED')
            assert.equal(parsed.postProcessing?.customFunction, undefined)
            assert.equal(typeof parsed.uploads, 'object')
            assert.equal(typeof parsed.uploads.isImageUploadAllowed, 'boolean')
            assert.equal(response.body.includes('THEME_UNPUBLISHED'), false)
            assert.equal(response.body.includes('THEME_OTHER'), false)
            assert.equal(response.body.includes(ready.ids.unpublished), false)
            assert.equal(response.body.includes(ready.ids.otherPublished), false)
        })

        test('a second published flow returns its own theme and not the other flow source', async () => {
            const response = await request(ready.port, `/api/v1/public-chatbotConfig/${ready.ids.otherPublished}`)
            assert.equal(response.status, 200, `other published public-chatbotConfig returned HTTP ${response.status}`)
            assertNoMarkers(response.body, 'other published public-chatbotConfig')
            const parsed = JSON.parse(response.body)
            assert.equal(parsed.title, 'THEME_OTHER')
            assert.equal(parsed.postProcessing?.customFunction, undefined)
            assert.equal(response.body.includes('THEME_PUBLISHED'), false)
            assert.equal(response.body.includes(ready.ids.published), false)
        })

        test('the same unpublished id is refused by the public chatflow route that checks isPublic', async () => {
            const response = await request(ready.port, `/api/v1/public-chatflows/${ready.ids.unpublished}`)
            assertRefused(response, 'unpublished public-chatflows')
        })

        test('the authenticated chatflow route rejects the same request with no credentials', async () => {
            const response = await request(ready.port, `/api/v1/chatflows/${ready.ids.unpublished}`)
            assertRefused(response, 'unauthenticated chatflows')
        })

        test('an unknown id does not disclose a stored configuration', async () => {
            const response = await request(ready.port, '/api/v1/public-chatbotConfig/00000000-0000-4000-8000-000000000000')
            assertNoMarkers(response.body, 'unknown public-chatbotConfig')
            assert.equal(response.body.includes('THEME_PUBLISHED'), false)
            assert.equal(response.body.includes('THEME_UNPUBLISHED'), false)
            assert.notEqual(response.status, 200)
        })
    })
}

describeAuthMode('platform basic auth enabled', {
    FLOWISE_USERNAME: 'flowise-test-user',
    FLOWISE_PASSWORD: 'flowise-test-password'
})

describeAuthMode('platform basic auth disabled', {})

/**
 * Spec for the /api/v1/metrics scrape.
 *
 * These tests fail while the metrics path is on the unauthenticated allowlist.
 * They pass once that path is rejected the same way as the rest of /api/v1
 * unless the caller presents the same credentials the other API routes require.
 *
 * Run from the repository root:
 *   pnpm --dir packages/components exec tsc -p tsconfig.json
 *   pnpm --dir packages/server exec tsc -p tsconfig.json
 *   node --test packages/server/test/metricsPublicAllowlist.test.js
 */
'use strict'

const assert = require('node:assert/strict')
const { spawn } = require('node:child_process')
const fs = require('node:fs')
const http = require('node:http')
const os = require('node:os')
const path = require('node:path')
const { after, before, describe, it } = require('node:test')

const PLACEHOLDER_USER = 'placeholder-user'
const PLACEHOLDER_PASSWORD = 'placeholder-password'
const PLACEHOLDER_API_KEY = 'placeholder-api-key'

const VERSION_MARKER = 'flowise_version_info'
const RUNTIME_MARKER = 'nodejs_version_info'
const CPU_MARKER = 'process_cpu_user_seconds_total'
const MEMORY_MARKER = 'process_resident_memory_bytes'
const REQUEST_COUNTER_MARKER = 'http_requests_total'
const REQUEST_DURATION_MARKER = 'http_request_duration_ms'
const LEAK_MARKERS = [
    VERSION_MARKER,
    RUNTIME_MARKER,
    CPU_MARKER,
    MEMORY_MARKER,
    REQUEST_COUNTER_MARKER,
    REQUEST_DURATION_MARKER
]

if (process.env.METRICS_ALLOWLIST_CHILD === '1') {
    const { start } = require('../dist/index.js')
    start()
        .then(() => {
            process.stdout.write('LISTENING\n')
        })
        .catch((error) => {
            console.error(error)
            process.exit(1)
        })
} else {
    const parentTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'flowise-metrics-parent-'))
    process.env.HOME = parentTmp
    process.env.LOG_PATH = path.join(parentTmp, 'logs')
    process.env.DATABASE_PATH = parentTmp
    process.env.SECRETKEY_PATH = parentTmp
    process.env.APIKEY_PATH = parentTmp
    process.env.DISABLE_FLOWISE_TELEMETRY = 'true'

    function leakedMarkers(body) {
        return LEAK_MARKERS.filter((marker) => body.includes(marker))
    }

    function assertRejected(response, label) {
        const leaked = leakedMarkers(response.body)
        assert.equal(
            response.status,
            401,
            `${label} must be rejected with 401 before any metrics are written, got ${response.status}; leaked: ${
                leaked.join(', ') || 'none'
            }`
        )
        assert.deepEqual(leaked, [], `${label} wrote metrics into the response: ${leaked.join(', ')}`)
    }

    function assertRegistry(response, label) {
        assert.equal(response.status, 200, `${label} should receive the registry, got ${response.status}`)
        assert.equal(response.body.includes(VERSION_MARKER), true, `${label} missing ${VERSION_MARKER}`)
        assert.match(response.body, /flowise_version_info\{[^}\n]*version="v[^"]+"/)
        assert.equal(response.body.includes(RUNTIME_MARKER), true, `${label} missing ${RUNTIME_MARKER}`)
        assert.equal(response.body.includes(CPU_MARKER), true, `${label} missing ${CPU_MARKER}`)
        assert.equal(response.body.includes(MEMORY_MARKER), true, `${label} missing ${MEMORY_MARKER}`)
        assert.match(response.type || '', /text\/plain/)
        assert.match(response.type || '', /version=0\.0\.4/)
    }

    function basicAuthorization() {
        return 'Basic ' + Buffer.from(`${PLACEHOLDER_USER}:${PLACEHOLDER_PASSWORD}`, 'utf8').toString('base64')
    }

    function bearerAuthorization(token) {
        return `Bearer ${token}`
    }

    function request(port, method, urlPath, headers) {
        return new Promise((resolve, reject) => {
            const req = http.request(
                {
                    hostname: '127.0.0.1',
                    port,
                    path: urlPath,
                    method,
                    headers: headers || {}
                },
                (res) => {
                    const chunks = []
                    res.on('data', (chunk) => chunks.push(chunk))
                    res.on('end', () => {
                        resolve({
                            status: res.statusCode,
                            type: res.headers['content-type'] || '',
                            body: Buffer.concat(chunks).toString('utf8')
                        })
                    })
                }
            )
            req.setTimeout(10000, () => {
                req.destroy(new Error(`${method} ${urlPath} timed out`))
            })
            req.on('error', reject)
            req.end()
        })
    }

    async function freePort() {
        const server = http.createServer()
        await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
        const port = server.address().port
        await new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())))
        return port
    }

    function writePlaceholderApiKey(directory) {
        const { generateSecretHash } = require('../dist/utils/apiKey')
        const content = [
            {
                keyName: 'placeholder',
                apiKey: PLACEHOLDER_API_KEY,
                apiSecret: generateSecretHash(PLACEHOLDER_API_KEY),
                createdAt: '01-Jan-00',
                id: 'placeholder-id'
            }
        ]
        fs.mkdirSync(directory, { recursive: true })
        fs.writeFileSync(path.join(directory, 'api.json'), JSON.stringify(content), 'utf8')
    }

    async function boot(options) {
        const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'flowise-metrics-child-'))
        const port = await freePort()
        writePlaceholderApiKey(directory)
        const env = { ...process.env }
        delete env.NODE_TEST_CONTEXT
        env.METRICS_ALLOWLIST_CHILD = '1'
        env.HOME = directory
        env.LOG_PATH = path.join(directory, 'logs')
        env.DATABASE_PATH = directory
        env.SECRETKEY_PATH = directory
        env.APIKEY_PATH = directory
        env.APIKEY_STORAGE_TYPE = 'json'
        env.DISABLE_FLOWISE_TELEMETRY = 'true'
        env.ENABLE_METRICS = 'true'
        env.HOST = '127.0.0.1'
        env.PORT = String(port)
        env.METRICS_INCLUDE_NODE_METRICS = options.includeNodeMetrics === false ? 'false' : 'true'
        if (options.provider) env.METRICS_PROVIDER = options.provider
        else delete env.METRICS_PROVIDER
        if (options.basicAuth) {
            env.FLOWISE_USERNAME = PLACEHOLDER_USER
            env.FLOWISE_PASSWORD = PLACEHOLDER_PASSWORD
        } else {
            delete env.FLOWISE_USERNAME
            delete env.FLOWISE_PASSWORD
        }

        const child = spawn(process.execPath, [__filename], {
            cwd: path.join(__dirname, '..'),
            env,
            stdio: ['ignore', 'pipe', 'pipe']
        })
        let stdout = ''
        let stderr = ''
        child.stdout.on('data', (chunk) => {
            stdout += chunk.toString('utf8')
        })
        child.stderr.on('data', (chunk) => {
            stderr += chunk.toString('utf8')
        })

        let settled = false
        const ready = new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                if (settled) return
                settled = true
                reject(new Error(`server did not listen\nstdout:\n${stdout}\nstderr:\n${stderr}`))
            }, 60000)
            child.on('exit', (code) => {
                if (settled) return
                settled = true
                clearTimeout(timer)
                reject(new Error(`server exited ${code}\nstdout:\n${stdout}\nstderr:\n${stderr}`))
            })
            child.stdout.on('data', () => {
                if (!settled && stdout.includes('LISTENING\n')) {
                    settled = true
                    clearTimeout(timer)
                    resolve()
                }
            })
        })
        await ready
        const deadline = Date.now() + 5000
        let accepting = false
        while (Date.now() < deadline) {
            try {
                await request(port, 'GET', '/api/v1/ping')
                accepting = true
                break
            } catch {
                await new Promise((resolve) => setTimeout(resolve, 50))
            }
        }
        if (!accepting) {
            throw new Error(`server did not accept connections\nstdout:\n${stdout}\nstderr:\n${stderr}`)
        }

        return {
            port,
            async stop() {
                if (!child.killed) {
                    child.kill('SIGTERM')
                    await new Promise((resolve) => {
                        const timer = setTimeout(() => {
                            child.kill('SIGKILL')
                            resolve()
                        }, 2000)
                        child.on('exit', () => {
                            clearTimeout(timer)
                            resolve()
                        })
                    })
                }
                fs.rmSync(directory, { recursive: true, force: true })
            }
        }
    }

    async function rejectUnauthenticatedScrapes(port, headers) {
        const cases = [
            ['GET', '/api/v1/metrics'],
            ['GET', '/api/v1/metrics/'],
            ['GET', '/api/v1/metrics/extra'],
            ['GET', '/api/v1/metrics?unused=1'],
            ['GET', '/api/v1/%6detrics'],
            ['POST', '/api/v1/metrics'],
            ['PUT', '/api/v1/metrics'],
            ['HEAD', '/api/v1/metrics']
        ]
        const failures = []
        for (const [method, urlPath] of cases) {
            const response = await request(port, method, urlPath, headers)
            const leaked = leakedMarkers(response.body)
            if (response.status !== 401 || leaked.length > 0) {
                failures.push(`${method} ${urlPath} status=${response.status} leaked=${leaked.join(', ') || 'none'}`)
            }
        }
        assert.deepEqual(failures, [], `unauthenticated metrics scrapes were served:\n${failures.join('\n')}`)
    }

    describe('basic auth configured and Prometheus selected by default', () => {
        let server
        before(async () => {
            server = await boot({ basicAuth: true })
        })
        after(async () => {
            if (server) await server.stop()
        })

        it('rejects an unauthenticated scrape while other API routes stay protected', async () => {
            assertRejected(await request(server.port, 'GET', '/api/v1/chatflows'), 'GET /api/v1/chatflows')
            await rejectUnauthenticatedScrapes(server.port)
        })

        it('rejects a scrape that presents the internal UI header without basic auth', async () => {
            await rejectUnauthenticatedScrapes(server.port, { 'x-request-from': 'internal' })
        })

        it('rejects a scrape that presents the internal UI header and the wrong basic auth', async () => {
            const headers = {
                'x-request-from': 'internal',
                authorization: 'Basic ' + Buffer.from(`${PLACEHOLDER_USER}:placeholder-wrong`, 'utf8').toString('base64')
            }
            await rejectUnauthenticatedScrapes(server.port, headers)
        })

        it('rejects a scrape that presents a bearer token that is not the stored API key', async () => {
            await rejectUnauthenticatedScrapes(server.port, { authorization: bearerAuthorization('placeholder-wrong-api-key') })
        })

        it('rejects the mixed-case metrics path', async () => {
            assertRejected(await request(server.port, 'GET', '/api/v1/Metrics'), 'GET /api/v1/Metrics')
        })

        it('returns the registry to the internal UI when basic auth matches', async () => {
            assertRegistry(
                await request(server.port, 'GET', '/api/v1/metrics', {
                    'x-request-from': 'internal',
                    authorization: basicAuthorization()
                }),
                'authorized basic auth'
            )
        })

        it('returns the registry to a caller that presents the stored API key', async () => {
            assertRegistry(
                await request(server.port, 'GET', '/api/v1/metrics', {
                    authorization: bearerAuthorization(PLACEHOLDER_API_KEY)
                }),
                'authorized API key while basic auth is configured'
            )
        })
    })

    describe('API key gate only, METRICS_PROVIDER=prometheus', () => {
        let server
        before(async () => {
            server = await boot({ basicAuth: false, provider: 'prometheus' })
        })
        after(async () => {
            if (server) await server.stop()
        })

        it('rejects an unauthenticated scrape while other API routes stay protected', async () => {
            assertRejected(await request(server.port, 'GET', '/api/v1/chatflows'), 'GET /api/v1/chatflows')
            await rejectUnauthenticatedScrapes(server.port)
        })

        it('rejects a scrape that presents a bearer token that is not the stored API key', async () => {
            await rejectUnauthenticatedScrapes(server.port, { authorization: bearerAuthorization('placeholder-wrong-api-key') })
        })

        it('returns the registry to a caller that presents the stored API key', async () => {
            assertRegistry(
                await request(server.port, 'GET', '/api/v1/metrics', {
                    authorization: bearerAuthorization(PLACEHOLDER_API_KEY)
                }),
                'authorized API key'
            )
        })
    })

    describe('API key gate only, default provider, node metrics disabled', () => {
        let server
        before(async () => {
            server = await boot({ basicAuth: false, includeNodeMetrics: false })
        })
        after(async () => {
            if (server) await server.stop()
        })

        it('rejects an unauthenticated scrape of the version gauge and request metrics', async () => {
            const response = await request(server.port, 'GET', '/api/v1/metrics')
            assert.equal(
                response.status,
                401,
                `unauthenticated scrape must be rejected, got ${response.status}; leaked: ${leakedMarkers(response.body).join(', ') || 'none'}`
            )
            assert.equal(response.body.includes(VERSION_MARKER), false)
            assert.equal(response.body.includes(REQUEST_COUNTER_MARKER), false)
            assert.equal(response.body.includes(REQUEST_DURATION_MARKER), false)
        })

        it('returns the version gauge to a caller that presents the stored API key', async () => {
            const response = await request(server.port, 'GET', '/api/v1/metrics', {
                authorization: bearerAuthorization(PLACEHOLDER_API_KEY)
            })
            assert.equal(response.status, 200, `authorized scrape got ${response.status}`)
            assert.match(response.body, /flowise_version_info\{[^}\n]*version="v[^"]+"/)
            assert.equal(response.body.includes(CPU_MARKER), false, 'node metrics were disabled')
        })
    })
}

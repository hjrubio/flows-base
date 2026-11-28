/**
 * Spec for the unauthenticated NVIDIA NIM management routes.
 *
 * These tests fail while `/api/v1/nvidia-nim` is on WHITELIST_URLS. They pass
 * once that prefix is removed and the routes go through the same credential
 * check as the rest of `/api/v1`. A response that is 401 only after the host
 * action has already run still fails.
 *
 * Run from the repository root:
 *   node --test packages/server/test/nvidia-nim/nvidia-nim-unauthenticated.test.cjs
 */
const assert = require('assert/strict')
const fs = require('fs')
const http = require('http')
const Module = require('module')
const os = require('os')
const path = require('path')
const { test, before, after } = require('node:test')

const PLACEHOLDER_NGC_KEY = 'placeholder-ngc-api-key'
const PLACEHOLDER_ADMIN_USER = 'placeholder-admin'
const PLACEHOLDER_ADMIN_PASSWORD = 'placeholder-admin-password'
const PULL_TAG = 'placeholder/model'
const EXPECTED_PULL_REF = 'nvcr.io/nim/placeholder/model:latest'
const START_TAG = 'placeholder.example/not-on-an-allowlist:pinned'
const PODMAN_PORT = 11444

const binDir = path.join(__dirname, 'bin')
const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flowise-nim-home-'))
const cacheDir = path.join(homeDir, 'nim-cache')
fs.mkdirSync(cacheDir, { recursive: true })

process.env.HOME = homeDir
process.env.USERPROFILE = homeDir
process.env.DATABASE_PATH = path.join(homeDir, 'db')
fs.mkdirSync(process.env.DATABASE_PATH, { recursive: true })
process.env.DISABLE_FLOWISE_TELEMETRY = 'true'
process.env.NIM_TEST_CACHE_DIR = cacheDir
delete process.env.ComSpec
delete process.env.COMSPEC
process.env.PATH = binDir + path.delimiter + process.env.PATH

for (const name of ['wsl', 'powershell', 'cmd.exe']) {
    fs.chmodSync(path.join(binDir, name), 0o755)
}

const hostCalls = []
const outboundCalls = []
const daemonCalls = []

const childProcess = require('child_process')
const originalSpawnSync = childProcess.spawnSync
const originalSpawn = childProcess.spawn
const originalExecSync = childProcess.execSync

function recordHost(type, cmd, args) {
    const argv = Array.isArray(args) ? args.map(String) : []
    hostCalls.push({ type, cmd: String(cmd), args: argv })
}

childProcess.spawnSync = function patchedSpawnSync(cmd, args, options) {
    recordHost('spawnSync', cmd, Array.isArray(args) ? args : [])
    if (String(cmd).includes('NIMSetup')) {
        return {
            pid: 0,
            output: [null, Buffer.from(''), Buffer.from('blocked')],
            stdout: '',
            stderr: 'blocked',
            status: 1,
            signal: null
        }
    }
    return originalSpawnSync.apply(this, arguments)
}
childProcess.spawn = function patchedSpawn(cmd, args, options) {
    recordHost('spawn', cmd, Array.isArray(args) ? args : [])
    return originalSpawn.apply(this, arguments)
}
childProcess.execSync = function patchedExecSync(cmd, options) {
    recordHost('execSync', cmd, [])
    return originalExecSync.apply(this, arguments)
}

const stubPath = path.join(__dirname, 'flowise-components-stub.js')
const originalResolve = Module._resolveFilename
Module._resolveFilename = function (request, parent, isMain, options) {
    if (request === 'flowise-components') return stubPath
    try {
        return originalResolve.call(this, request, parent, isMain, options)
    } catch (error) {
        // Server routes imported beside the NIM router pull optional workspace
        // packages that are not installed in this test process. The NIM path
        // does not import them; a real missing dependency of that path still
        // fails the admin test below, which requires the container runtime call.
        if (error && error.code === 'MODULE_NOT_FOUND' && !request.startsWith('.') && !path.isAbsolute(request)) {
            return stubPath
        }
        throw error
    }
}

const originalLoad = Module._load
Module._load = function (request, parent, isMain) {
    const exported = originalLoad.apply(this, arguments)
    if (request === 'axios' && exported && exported.defaults && !exported.__nimTestAdapter) {
        exported.defaults.adapter = async function nimTestAdapter(config) {
            outboundCalls.push({ method: config.method, url: config.url })
            const error = new Error('outbound HTTP blocked by test harness')
            error.code = 'EBLOCKED'
            throw error
        }
        exported.__nimTestAdapter = true
    }
    return exported
}

require('ts-node').register({
    transpileOnly: true,
    project: path.join(__dirname, '..', '..', 'tsconfig.json')
})

const { App } = require('../../src/index.ts')

function redactDaemonCall(req, rawBody) {
    let body = rawBody.toString('utf8')
    try {
        const parsed = JSON.parse(body)
        if (parsed && parsed.env && Object.prototype.hasOwnProperty.call(parsed.env, 'NGC_API_KEY')) {
            parsed.env.NGC_API_KEY = 'REDACTED'
        }
        if (parsed && Object.prototype.hasOwnProperty.call(parsed, 'password')) {
            parsed.password = 'REDACTED'
        }
        body = JSON.stringify(parsed)
    } catch {
        body = body.replaceAll(PLACEHOLDER_NGC_KEY, 'REDACTED')
    }

    let authNote = ''
    const header = req.headers['x-registry-auth']
    if (header) {
        const raw = String(header)
        let decoded = ''
        try {
            decoded = Buffer.from(raw, 'base64url').toString('utf8')
        } catch {
            decoded = ''
        }
        if (!decoded) {
            try {
                decoded = Buffer.from(raw, 'base64').toString('utf8')
            } catch {
                decoded = ''
            }
        }
        authNote = decoded.replaceAll(PLACEHOLDER_NGC_KEY, 'REDACTED')
    }

    return { method: req.method, url: req.url, body, authNote }
}

function resetNim() {
    const { NimContainerManager } = require('nim-container-manager')
    NimContainerManager._instance = null
    process.env.LLM_PROVIDER = 'nvidia-nim'
    process.env.NVIDIA_NIM_LLM_MODE = 'managed'
    delete process.env.NVIDIA_NIM_LLM_NGC_API_KEY
}

function useWindowsRuntime() {
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true })
}

function httpRequest(app, { method, requestPath, body, headers }) {
    return new Promise((resolve, reject) => {
        const server = http.createServer(app)
        server.listen(0, '127.0.0.1', () => {
            const { port } = server.address()
            const payload = body === undefined ? null : Buffer.from(JSON.stringify(body))
            const req = http.request(
                {
                    hostname: '127.0.0.1',
                    port,
                    path: requestPath,
                    method,
                    headers: {
                        ...(payload
                            ? { 'Content-Type': 'application/json', 'Content-Length': String(payload.length) }
                            : {}),
                        ...(headers || {})
                    }
                },
                (res) => {
                    const chunks = []
                    res.on('data', (chunk) => chunks.push(chunk))
                    res.on('end', () => {
                        server.close(() => {
                            resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') })
                        })
                    })
                }
            )
            req.on('error', (error) => {
                server.close(() => reject(error))
            })
            if (payload) req.write(payload)
            req.end()
        })
    })
}

async function configureApp(withAdminPassword) {
    if (withAdminPassword) {
        process.env.FLOWISE_USERNAME = PLACEHOLDER_ADMIN_USER
        process.env.FLOWISE_PASSWORD = PLACEHOLDER_ADMIN_PASSWORD
    } else {
        delete process.env.FLOWISE_USERNAME
        delete process.env.FLOWISE_PASSWORD
    }
    const app = new App()
    await app.config()
    return app.app
}

function basicAuthHeader() {
    const token = Buffer.from(`${PLACEHOLDER_ADMIN_USER}:${PLACEHOLDER_ADMIN_PASSWORD}`).toString('base64')
    return {
        'x-request-from': 'internal',
        authorization: `Basic ${token}`
    }
}

let daemonServer

before(async () => {
    daemonServer = http.createServer((req, res) => {
        const chunks = []
        req.on('data', (chunk) => chunks.push(chunk))
        req.on('end', () => {
            const recorded = redactDaemonCall(req, Buffer.concat(chunks))
            daemonCalls.push(recorded)
            const pathname = req.url.split('?')[0]
            if (pathname === '/auth' || pathname.endsWith('/auth')) {
                res.writeHead(200, { 'Content-Type': 'application/json' })
                res.end(JSON.stringify({ Status: 'Login Succeeded' }))
                return
            }
            if (pathname === '/info' || pathname.endsWith('/info')) {
                res.writeHead(200, { 'Content-Type': 'application/json' })
                res.end(JSON.stringify({ ID: 'podman-test' }))
                return
            }
            if (pathname === '/images/create' || pathname.startsWith('/images/create')) {
                res.writeHead(200, { 'Content-Type': 'application/json' })
                res.end(JSON.stringify({ status: 'Pulling fs layer' }))
                return
            }
            if (pathname.includes('/libpod/containers/create')) {
                res.writeHead(201, { 'Content-Type': 'application/json' })
                res.end(JSON.stringify({ Id: 'container-1' }))
                return
            }
            if (pathname.includes('/containers/container-1/start')) {
                res.writeHead(204)
                res.end()
                return
            }
            if (pathname.startsWith('/containers/json')) {
                res.writeHead(200, { 'Content-Type': 'application/json' })
                res.end(
                    JSON.stringify([
                        {
                            Id: 'container-1',
                            Names: ['/nim-test'],
                            State: 'running',
                            Status: 'Up',
                            Ports: [{ Type: 'tcp', PublicPort: 8000 }],
                            ImageID: 'sha256:abc'
                        }
                    ])
                )
                return
            }
            if (pathname.startsWith('/images/json')) {
                res.writeHead(200, { 'Content-Type': 'application/json' })
                res.end('[]')
                return
            }
            res.writeHead(404, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ message: 'unhandled stand-in route', path: pathname }))
        })
    })
    await new Promise((resolve, reject) => {
        daemonServer.once('error', reject)
        daemonServer.listen(PODMAN_PORT, '127.0.0.1', resolve)
    })
})

after(async () => {
    if (daemonServer) {
        await new Promise((resolve) => daemonServer.close(resolve))
    }
    fs.rmSync(homeDir, { recursive: true, force: true })
})

function callsSince(snapshot) {
    return {
        host: hostCalls.slice(snapshot.host),
        outbound: outboundCalls.slice(snapshot.outbound),
        daemon: daemonCalls.slice(snapshot.daemon)
    }
}

function snapshotCalls() {
    return { host: hostCalls.length, outbound: outboundCalls.length, daemon: daemonCalls.length }
}

function installerCalls(host) {
    return host.filter((call) => call.cmd.includes('NIMSetup') || call.args.some((arg) => arg.includes('NIMSetup')))
}

function describeCalls(effects) {
    return JSON.stringify(
        {
            host: effects.host.map((call) => ({ type: call.type, cmd: call.cmd, args: call.args })),
            outbound: effects.outbound,
            daemon: effects.daemon
        },
        null,
        2
    )
}

test('credential check is active for a route that is not on the allowlist', async () => {
    for (const withAdminPassword of [true, false]) {
        const app = await configureApp(withAdminPassword)
        const ping = await httpRequest(app, { method: 'GET', requestPath: '/api/v1/ping' })
        assert.equal(ping.status, 200, ping.body)
        assert.equal(ping.body, 'pong')

        const nodes = await httpRequest(app, { method: 'GET', requestPath: '/api/v1/nodes' })
        assert.equal(nodes.status, 401, nodes.body)
    }
})

test('an admin session can preload, pull, and start through the real NIM manager', async () => {
    useWindowsRuntime()
    resetNim()
    const app = await configureApp(true)
    const headers = basicAuthHeader()
    const mark = snapshotCalls()

    const preload = await httpRequest(app, { method: 'GET', requestPath: '/api/v1/nvidia-nim/preload', headers })
    const installer = await httpRequest(app, {
        method: 'GET',
        requestPath: '/api/v1/nvidia-nim/download-installer',
        headers
    })
    const pull = await httpRequest(app, {
        method: 'POST',
        requestPath: '/api/v1/nvidia-nim/pull-image',
        headers,
        body: { imageTag: PULL_TAG, apiKey: PLACEHOLDER_NGC_KEY }
    })
    const started = await httpRequest(app, {
        method: 'POST',
        requestPath: '/api/v1/nvidia-nim/start-container',
        headers,
        body: { imageTag: START_TAG, apiKey: PLACEHOLDER_NGC_KEY }
    })

    await new Promise((resolve) => setTimeout(resolve, 300))
    const effects = callsSince(mark)

    assert.equal(preload.status, 200, preload.body)
    assert.match(preload.body, /Preloaded NIM/)
    assert.equal(installer.status, 200, installer.body)
    assert.equal(pull.status, 200, pull.body + '\n' + describeCalls(effects))
    assert.match(pull.body, new RegExp(PULL_TAG.replace('/', '\\/')))
    assert.equal(started.status, 200, started.body + '\n' + describeCalls(effects))
    assert.match(started.body, new RegExp(START_TAG.replace(/[.]/g, '\\.')))

    assert.ok(
        installerCalls(effects.host).length > 0,
        'download-installer did not spawn the bundled NIM installer\n' + describeCalls(effects)
    )
    const pullCall = effects.daemon.find((call) => call.url.startsWith('/images/create'))
    assert.ok(pullCall, 'pull-image did not call the container runtime\n' + describeCalls(effects))
    const pullUrl = new URL(pullCall.url, 'http://runtime.local')
    assert.equal(pullUrl.searchParams.get('fromImage'), 'nvcr.io/nim/placeholder/model')
    assert.equal(pullUrl.searchParams.get('tag'), 'latest')
    const pullBody = JSON.parse(pullCall.body)
    assert.equal(pullBody.fromImage, 'nvcr.io/nim/placeholder/model')
    assert.equal(pullBody.tag, 'latest')

    const create = effects.daemon.find((call) => call.url.includes('/libpod/containers/create'))
    assert.ok(create, 'start-container did not create a container\n' + describeCalls(effects))
    const createBody = JSON.parse(create.body)
    assert.equal(createBody.image, START_TAG)
    assert.deepEqual(createBody.devices, [{ path: 'nvidia.com/gpu=all', type: 'gpu' }])
    assert.ok(
        effects.daemon.some((call) => call.url.includes('/containers/container-1/start')),
        'start-container did not start the created container\n' + describeCalls(effects)
    )
})

async function assertUnauthenticatedManagementIsRefused(withAdminPassword) {
    useWindowsRuntime()
    resetNim()
    const app = await configureApp(withAdminPassword)
    const mark = snapshotCalls()
    const responses = []

    responses.push(['preload', await httpRequest(app, { method: 'GET', requestPath: '/api/v1/nvidia-nim/preload' })])
    responses.push([
        'download-installer',
        await httpRequest(app, { method: 'GET', requestPath: '/api/v1/nvidia-nim/download-installer' })
    ])
    responses.push([
        'pull-image',
        await httpRequest(app, {
            method: 'POST',
            requestPath: '/api/v1/nvidia-nim/pull-image',
            body: { imageTag: PULL_TAG, apiKey: PLACEHOLDER_NGC_KEY }
        })
    ])
    responses.push([
        'start-container',
        await httpRequest(app, {
            method: 'POST',
            requestPath: '/api/v1/nvidia-nim/start-container',
            body: { imageTag: START_TAG, apiKey: PLACEHOLDER_NGC_KEY }
        })
    ])
    responses.push([
        'get-image',
        await httpRequest(app, {
            method: 'POST',
            requestPath: '/api/v1/nvidia-nim/get-image',
            body: { imageTag: EXPECTED_PULL_REF }
        })
    ])
    responses.push([
        'get-container',
        await httpRequest(app, {
            method: 'POST',
            requestPath: '/api/v1/nvidia-nim/get-container',
            body: { imageTag: EXPECTED_PULL_REF }
        })
    ])
    responses.push(['get-token', await httpRequest(app, { method: 'GET', requestPath: '/api/v1/nvidia-nim/get-token' })])

    await new Promise((resolve) => setTimeout(resolve, 300))
    const effects = callsSince(mark)
    const summary = responses.map(([name, response]) => `${name}=${response.status} ${response.body}`).join('\n')

    for (const [name, response] of responses) {
        assert.equal(response.status, 401, `${name} was reachable without credentials\n${summary}`)
    }
    assert.equal(effects.daemon.length, 0, 'container runtime was called without credentials\n' + describeCalls(effects))
    assert.equal(installerCalls(effects.host).length, 0, 'NIM installer was spawned without credentials\n' + describeCalls(effects))
    assert.equal(
        effects.host.filter((call) => call.cmd === 'wsl' || call.cmd === 'powershell' || call.cmd.endsWith('/wsl') || call.cmd.endsWith('/powershell')).length,
        0,
        'host runtime commands ran without credentials\n' + describeCalls(effects)
    )
    assert.equal(effects.outbound.length, 0, 'token endpoint was called without credentials\n' + describeCalls(effects))
}

test('unauthenticated callers are refused when an admin password is configured', async () => {
    await assertUnauthenticatedManagementIsRefused(true)
})

test('unauthenticated callers are refused when only API keys are configured', async () => {
    await assertUnauthenticatedManagementIsRefused(false)
})

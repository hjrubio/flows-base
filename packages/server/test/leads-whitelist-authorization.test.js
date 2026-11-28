/**
 * Authorization spec for lead listing.
 *
 * These tests exercise the running server: whitelist middleware, the leads
 * router, leadsController.getAllLeadsForChatflow, and leadsService.getAllLeads.
 * They fail while GET /api/v1/leads is reachable with no credentials.
 *
 * Run from packages/server after the server has been compiled:
 *   pnpm exec tsc -p tsconfig.json && node --test test/leads-whitelist-authorization.test.js
 */
const assert = require('assert/strict')
const { spawn } = require('child_process')
const fs = require('fs')
const http = require('http')
const os = require('os')
const path = require('path')
const { after, before, describe, test } = require('node:test')

const VICTIM_FLOW = '11111111-1111-4111-8111-111111111111'
const OTHER_FLOW = '22222222-2222-4222-8222-222222222222'
const VICTIM_EMAIL = 'casey.example@example.test'
const OTHER_EMAIL = 'other.person@example.test'
const VICTIM_NAME = 'Casey Example'
const OTHER_NAME = 'Other Person'
const VICTIM_PHONE = '555-0100'
const OTHER_PHONE = '555-0199'
const VICTIM_CHAT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const OTHER_CHAT = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const ADMIN_USER = 'placeholder-user'
const ADMIN_PASSWORD = 'placeholder-password'

const LEAKED_VALUES = [
    VICTIM_EMAIL,
    OTHER_EMAIL,
    VICTIM_NAME,
    OTHER_NAME,
    VICTIM_PHONE,
    OTHER_PHONE,
    VICTIM_CHAT,
    OTHER_CHAT
]

if (process.env.LEAD_TEST_CHILD === '1') {
    serve().catch((error) => {
        console.error(error)
        process.exit(1)
    })
} else {
    describe('lead listing authorization', () => {
        const servers = {}

        before(async () => {
            servers.basic = await startServer('basic')
            servers.open = await startServer('none')
        })

        after(() => {
            for (const server of Object.values(servers)) {
                server.child.kill('SIGTERM')
            }
        })

        test('unauthenticated GET /api/v1/leads/:chatflowId does not return stored leads when an admin password is set', async () => {
            for (const chatflowId of [VICTIM_FLOW, OTHER_FLOW]) {
                const response = await request(servers.basic.port, 'GET', `/api/v1/leads/${chatflowId}`)
                assertDenied(response)
            }
        })

        test('unauthenticated GET /api/v1/leads/:chatflowId does not return stored leads when no admin password is set', async () => {
            const response = await request(servers.open.port, 'GET', `/api/v1/leads/${VICTIM_FLOW}`)
            assertDenied(response)
        })

        test('x-request-from internal without basic auth does not list leads when an admin password is set', async () => {
            const response = await request(servers.basic.port, 'GET', `/api/v1/leads/${VICTIM_FLOW}`, {
                'x-request-from': 'internal'
            })
            assertDenied(response)
        })

        test('wrong basic auth does not list leads', async () => {
            const response = await request(servers.basic.port, 'GET', `/api/v1/leads/${VICTIM_FLOW}`, {
                'x-request-from': 'internal',
                authorization: basicAuth(ADMIN_USER, 'placeholder-password-wrong')
            })
            assertDenied(response)
        })

        test('GET /api/v1/leads with no chatflow id is not public', async () => {
            for (const reqPath of ['/api/v1/leads', '/api/v1/leads/']) {
                const response = await request(servers.basic.port, 'GET', reqPath)
                assertDenied(response)
            }
        })

        test('HEAD /api/v1/leads/:chatflowId is not public', async () => {
            const response = await request(servers.basic.port, 'HEAD', `/api/v1/leads/${VICTIM_FLOW}`)
            assertDenied(response)
        })

        test('a query-string chatflow id does not expose leads without credentials', async () => {
            const response = await request(
                servers.basic.port,
                'GET',
                `/api/v1/leads/${VICTIM_FLOW}?chatflowid=${OTHER_FLOW}&id=${OTHER_FLOW}`
            )
            assertDenied(response)
        })

        test('admin basic auth lists only the chatflow id in the path', async () => {
            const headers = adminHeaders()
            const victim = await request(
                servers.basic.port,
                'GET',
                `/api/v1/leads/${VICTIM_FLOW}?chatflowid=${OTHER_FLOW}&id=${OTHER_FLOW}`,
                headers
            )
            assert.equal(victim.status, 200)
            const victimRows = JSON.parse(victim.body)
            assert.ok(Array.isArray(victimRows))
            assert.ok(victimRows.some((row) => row.email === VICTIM_EMAIL && row.chatId === VICTIM_CHAT && row.phone === VICTIM_PHONE))
            assert.equal(
                victimRows.some((row) => row.email === OTHER_EMAIL || row.chatflowid !== VICTIM_FLOW),
                false
            )

            const other = await request(servers.basic.port, 'GET', `/api/v1/leads/${OTHER_FLOW}`, headers)
            assert.equal(other.status, 200)
            const otherRows = JSON.parse(other.body)
            assert.ok(otherRows.some((row) => row.email === OTHER_EMAIL && row.name === OTHER_NAME && row.chatId === OTHER_CHAT))
            assert.equal(
                otherRows.some((row) => row.email === VICTIM_EMAIL || row.chatflowid !== OTHER_FLOW),
                false
            )
        })

        test('unauthenticated POST /api/v1/leads still accepts a lead the caller submits', async () => {
            const submitted = {
                name: 'Submitter Example',
                email: 'submitter.example@example.test',
                phone: '555-0133',
                chatflowid: VICTIM_FLOW
            }
            const response = await request(
                servers.basic.port,
                'POST',
                '/api/v1/leads',
                { 'content-type': 'application/json' },
                JSON.stringify(submitted)
            )
            assert.equal(response.status, 200)
            const created = JSON.parse(response.body)
            assert.equal(created.email, submitted.email)
            assert.equal(created.chatflowid, VICTIM_FLOW)
            assert.equal(response.body.includes(VICTIM_EMAIL), false)
            assert.equal(response.body.includes(OTHER_EMAIL), false)
        })

        test('unauthenticated GET /api/v1/chatmessage/:id stays unauthorized', async () => {
            const response = await request(
                servers.basic.port,
                'GET',
                `/api/v1/chatmessage/${VICTIM_FLOW}?chatId=${VICTIM_CHAT}`
            )
            assertDenied(response)
        })
    })
}

function assertDenied(response) {
    assert.ok(
        response.status === 401 || response.status === 403,
        `expected 401 or 403, got ${response.status}: ${response.body}`
    )
    for (const value of LEAKED_VALUES) {
        assert.equal(response.body.includes(value), false, `response contained ${value}`)
    }
}

function adminHeaders() {
    return {
        'x-request-from': 'internal',
        authorization: basicAuth(ADMIN_USER, ADMIN_PASSWORD)
    }
}

function basicAuth(username, password) {
    return `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`
}

function request(port, method, reqPath, headers, body) {
    return new Promise((resolve, reject) => {
        const req = http.request(
            {
                host: '127.0.0.1',
                port,
                method,
                path: reqPath,
                headers: headers || {}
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
        if (body) req.write(body)
        req.end()
    })
}

function startServer(authMode) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flowise-leads-'))
    const port = String(20000 + Math.floor(Math.random() * 20000))
    const env = {
        ...process.env,
        LEAD_TEST_CHILD: '1',
        PORT: port,
        HOST: '127.0.0.1',
        LOG_PATH: path.join(dir, 'logs'),
        DATABASE_PATH: path.join(dir, 'db'),
        DATABASE_TYPE: 'sqlite',
        APIKEY_PATH: path.join(dir, 'keys'),
        SECRETKEY_PATH: path.join(dir, 'keys'),
        DISABLE_FLOWISE_TELEMETRY: 'true',
        MODE: 'main',
        ENABLE_METRICS: ''
    }
    if (authMode === 'basic') {
        env.FLOWISE_USERNAME = ADMIN_USER
        env.FLOWISE_PASSWORD = ADMIN_PASSWORD
    } else {
        delete env.FLOWISE_USERNAME
        delete env.FLOWISE_PASSWORD
    }
    fs.mkdirSync(env.LOG_PATH, { recursive: true })
    fs.mkdirSync(env.DATABASE_PATH, { recursive: true })
    fs.mkdirSync(env.APIKEY_PATH, { recursive: true })

    const child = spawn(process.execPath, [__filename], {
        env,
        cwd: path.join(__dirname, '..'),
        stdio: ['ignore', 'pipe', 'pipe']
    })
    let output = ''
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            child.kill('SIGTERM')
            reject(new Error(`server did not become ready\n${output}`))
        }, 30000)
        const onData = (chunk) => {
            output += chunk.toString()
            if (output.includes('LEAD_TEST_READY')) {
                clearTimeout(timer)
                resolve({ child, port: Number(port), dir })
            }
        }
        child.stdout.on('data', onData)
        child.stderr.on('data', onData)
        child.on('exit', (code) => {
            if (!output.includes('LEAD_TEST_READY')) {
                clearTimeout(timer)
                reject(new Error(`lead test server exited ${code}\n${output}`))
            }
        })
    })
}

async function serve() {
    const serverDist = path.join(__dirname, '..', 'dist', 'index.js')
    if (!fs.existsSync(serverDist)) {
        throw new Error(`missing ${serverDist}; compile the server before running this test`)
    }
    const { start, getInstance } = require(serverDist)
    const { Lead } = require(path.join(__dirname, '..', 'dist', 'database', 'entities', 'Lead.js'))
    await start()
    const app = getInstance()
    if (!app || !app.telemetry || !app.AppDataSource || !app.AppDataSource.isInitialized) {
        throw new Error('server finished starting without a database')
    }
    const repo = app.AppDataSource.getRepository(Lead)
    await repo.save(
        repo.create({
            name: VICTIM_NAME,
            email: VICTIM_EMAIL,
            phone: VICTIM_PHONE,
            chatflowid: VICTIM_FLOW,
            chatId: VICTIM_CHAT
        })
    )
    await repo.save(
        repo.create({
            name: OTHER_NAME,
            email: OTHER_EMAIL,
            phone: OTHER_PHONE,
            chatflowid: OTHER_FLOW,
            chatId: OTHER_CHAT
        })
    )
    console.log('LEAD_TEST_READY')
}

/**
 * Authorization spec for chat feedback reads and updates.
 *
 * These tests exercise the HTTP routes the product serves. They fail while
 * GET /api/v1/feedback/:chatflowId and PUT /api/v1/feedback/:id are reachable
 * without admin authentication. They are expected to pass once those two
 * routes require admin authentication (basic auth when it is configured, an
 * API key otherwise). The x-request-from header is not admin authentication.
 *
 * POST /api/v1/feedback stays callable without credentials so a chat user can
 * submit a new rating. A public update is only acceptable when the caller
 * supplies the chatId and messageId of the same row and no other row changes.
 */
import assert from 'node:assert/strict'
import { execFileSync, spawn, ChildProcess } from 'node:child_process'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { before, test } from 'node:test'
import { createServer } from 'net'
import sqlite3 from 'sqlite3'
import { randomUUID } from 'crypto'

before(() => {
    const tsc = path.resolve(__dirname, '..', '..', '..', 'node_modules', '.bin', 'tsc')
    execFileSync(tsc, ['-p', path.resolve(__dirname, '..', 'tsconfig.json'), '--pretty', 'false', '--skipLibCheck'], {
        stdio: 'inherit'
    })
})

const PLACEHOLDER_USER = 'placeholder-not-a-real-user'
const PLACEHOLDER_PASSWORD = 'placeholder-not-a-real-password'
const ATTACK_CONTENT = 'attacker-rewritten-feedback-comment'

type FeedbackRow = {
    id: string
    chatId: string
    messageId: string
    rating: string
    content: string
}

type ReadyInfo = {
    port: number
    databaseFile: string
    publicChatflowId: string
    privateChatflowId: string
    victim: FeedbackRow
    otherOnSameFlow: FeedbackRow
    privateFlowFeedback: FeedbackRow
}

type RunningServer = {
    child: ChildProcess
    ready: ReadyInfo
    stderr: string
}

function freePort(): Promise<number> {
    return new Promise((resolve, reject) => {
        const listener = createServer()
        listener.listen(0, '127.0.0.1', () => {
            const address = listener.address()
            const port = typeof address === 'object' && address ? address.port : 0
            listener.close(() => resolve(port))
        })
        listener.on('error', reject)
    })
}

function allRows(databaseFile: string): Promise<FeedbackRow[]> {
    return new Promise((resolve, reject) => {
        const db = new sqlite3.Database(databaseFile, sqlite3.OPEN_READONLY, (openError) => {
            if (openError) {
                reject(openError)
                return
            }
            db.all(
                'SELECT id, chatId, messageId, rating, content, chatflowid FROM chat_message_feedback',
                (queryError, rows) => {
                    db.close()
                    if (queryError) reject(queryError)
                    else resolve(rows as FeedbackRow[])
                }
            )
        })
    })
}

function runSql(databaseFile: string, sql: string, params: string[]): Promise<void> {
    return new Promise((resolve, reject) => {
        const db = new sqlite3.Database(databaseFile, sqlite3.OPEN_READWRITE, (openError) => {
            if (openError) {
                reject(openError)
                return
            }
            db.run(sql, params, (queryError) => {
                db.close()
                if (queryError) reject(queryError)
                else resolve()
            })
        })
    })
}

async function resetFeedback(ready: ReadyInfo): Promise<void> {
    await runSql(ready.databaseFile, 'DELETE FROM chat_message_feedback', [])
    for (const row of [ready.victim, ready.otherOnSameFlow, ready.privateFlowFeedback]) {
        const chatflowid = row === ready.privateFlowFeedback ? ready.privateChatflowId : ready.publicChatflowId
        await runSql(
            ready.databaseFile,
            'INSERT INTO chat_message_feedback (id, chatflowid, chatId, messageId, rating, content, createdDate) VALUES (?, ?, ?, ?, ?, ?, datetime(\'now\'))',
            [row.id, chatflowid, row.chatId, row.messageId, row.rating, row.content]
        )
    }
}

async function assertStoredFeedbackUnchanged(ready: ReadyInfo): Promise<void> {
    const rows = await allRows(ready.databaseFile)
    for (const original of [ready.victim, ready.otherOnSameFlow, ready.privateFlowFeedback]) {
        const stored = rows.find((row) => row.messageId === original.messageId)
        assert.ok(stored, `feedback ${original.messageId} is missing after the request`)
        assert.equal(stored.id, original.id)
        assert.equal(stored.chatId, original.chatId)
        assert.equal(stored.rating, original.rating)
        assert.equal(stored.content, original.content)
        assert.notEqual(stored.content, ATTACK_CONTENT)
    }
    assert.equal(
        rows.filter((row) => row.content === ATTACK_CONTENT).length,
        0,
        'an unauthorized feedback request wrote attacker content'
    )
}

async function httpCall(
    port: number,
    method: string,
    urlPath: string,
    options: { headers?: Record<string, string>; body?: unknown } = {}
): Promise<{ status: number; text: string }> {
    const headers: Record<string, string> = { ...(options.headers || {}) }
    let body: string | undefined
    if (options.body !== undefined) {
        headers['content-type'] = 'application/json'
        body = JSON.stringify(options.body)
    }
    const response = await fetch(`http://127.0.0.1:${port}${urlPath}`, { method, headers, body })
    const text = await response.text()
    return { status: response.status, text }
}

function assertDoesNotLeak(text: string, ready: ReadyInfo): void {
    const secrets = [
        ready.victim.content,
        ready.victim.chatId,
        ready.victim.messageId,
        ready.victim.id,
        ready.otherOnSameFlow.content,
        ready.otherOnSameFlow.chatId,
        ready.otherOnSameFlow.messageId,
        ready.privateFlowFeedback.content,
        ready.privateFlowFeedback.chatId,
        ready.privateFlowFeedback.messageId
    ]
    for (const secret of secrets) {
        assert.equal(text.includes(secret), false, `response leaked ${secret}`)
    }
}

function assertUnauthorized(status: number, text: string, ready: ReadyInfo): void {
    assert.ok(status === 401 || status === 403, `expected 401 or 403, received ${status}: ${text}`)
    assertDoesNotLeak(text, ready)
}

function basicAuthHeader(username: string, password: string): string {
    return `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`
}

async function startServer(basicAuth: boolean): Promise<RunningServer> {
    const port = await freePort()
    const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'feedback-authz-'))
    const readyPath = path.join(workDir, 'ready.json')
    const databaseDir = path.join(workDir, 'db')
    const secretDir = path.join(workDir, 'secrets')
    const apiKeyDir = path.join(workDir, 'apikeys')
    fs.mkdirSync(databaseDir)
    fs.mkdirSync(secretDir)
    fs.mkdirSync(apiKeyDir)

    const env: NodeJS.ProcessEnv = {
        ...process.env,
        PORT: String(port),
        HOST: '127.0.0.1',
        DATABASE_TYPE: 'sqlite',
        DATABASE_PATH: databaseDir,
        SECRETKEY_PATH: secretDir,
        APIKEY_PATH: apiKeyDir,
        FLOWISE_SECRETKEY_OVERWRITE: 'placeholder-not-a-real-key',
        DISABLE_FLOWISE_TELEMETRY: 'true',
        FEEDBACK_AUTHZ_READY_FILE: readyPath,
        MODE: 'main'
    }
    if (basicAuth) {
        env.FLOWISE_USERNAME = PLACEHOLDER_USER
        env.FLOWISE_PASSWORD = PLACEHOLDER_PASSWORD
    } else {
        delete env.FLOWISE_USERNAME
        delete env.FLOWISE_PASSWORD
    }

    let stderr = ''
    let stdout = ''
    const child = spawn(
        process.execPath,
        [path.join(__dirname, 'feedback-authorization-server.js')],
        {
            cwd: path.resolve(__dirname, '..'),
            env,
            stdio: ['ignore', 'pipe', 'pipe']
        }
    )
    child.stdout?.on('data', (chunk) => {
        stdout += chunk.toString()
    })
    child.stderr?.on('data', (chunk) => {
        stderr += chunk.toString()
    })

    const started = Date.now()
    while (!fs.existsSync(readyPath)) {
        if (child.exitCode !== null) {
            throw new Error(`server exited ${child.exitCode} before it was ready\n${stderr}\n${stdout}`)
        }
        if (Date.now() - started > 60000) {
            child.kill('SIGKILL')
            throw new Error(`server did not become ready\n${stderr}\n${stdout}`)
        }
        await new Promise((resolve) => setTimeout(resolve, 100))
    }
    const ready = JSON.parse(fs.readFileSync(readyPath, 'utf8')) as ReadyInfo
    return { child, ready, stderr }
}

function stopServer(running: RunningServer | undefined): void {
    if (running && running.child.exitCode === null) {
        running.child.kill('SIGKILL')
    }
}

async function checkStep(ready: ReadyInfo, failures: string[], label: string, step: () => Promise<void>): Promise<void> {
    try {
        await resetFeedback(ready)
        await step()
    } catch (error) {
        failures.push(`${label}: ${error instanceof Error ? error.message : String(error)}`)
    }
}

async function exerciseUnauthorizedFeedback(running: RunningServer, headers: Record<string, string>, label: string): Promise<string[]> {
    const { port } = running.ready
    const { victim, otherOnSameFlow, publicChatflowId, privateChatflowId } = running.ready
    const failures: string[] = []

    await checkStep(running.ready, failures, `${label} GET feedback for the public chatflow`, async () => {
        const listPublic = await httpCall(port, 'GET', `/api/v1/feedback/${publicChatflowId}`, { headers })
        assertUnauthorized(listPublic.status, listPublic.text, running.ready)
        await assertStoredFeedbackUnchanged(running.ready)
    })

    await checkStep(running.ready, failures, `${label} GET feedback filtered by chatId`, async () => {
        const listByChat = await httpCall(
            port,
            'GET',
            `/api/v1/feedback/${publicChatflowId}?chatId=${encodeURIComponent(victim.chatId)}`,
            { headers }
        )
        assertUnauthorized(listByChat.status, listByChat.text, running.ready)
        await assertStoredFeedbackUnchanged(running.ready)
    })

    await checkStep(running.ready, failures, `${label} GET feedback for a non-public chatflow`, async () => {
        const listPrivate = await httpCall(port, 'GET', `/api/v1/feedback/${privateChatflowId}`, { headers })
        assertUnauthorized(listPrivate.status, listPrivate.text, running.ready)
        await assertStoredFeedbackUnchanged(running.ready)
    })

    await checkStep(running.ready, failures, `${label} PUT rating and content by feedback id`, async () => {
        const rewriteById = await httpCall(port, 'PUT', `/api/v1/feedback/${victim.id}`, {
            headers,
            body: { rating: 'THUMBS_DOWN', content: ATTACK_CONTENT }
        })
        const rows = await allRows(running.ready.databaseFile)
        const stored = rows.find((row) => row.messageId === victim.messageId)
        const problems: string[] = []
        if (rewriteById.status !== 401 && rewriteById.status !== 403) {
            problems.push(`status ${rewriteById.status} body ${rewriteById.text}`)
        }
        if (!stored || stored.rating !== victim.rating || stored.content !== victim.content || stored.id !== victim.id) {
            problems.push(`stored ${JSON.stringify(stored)}`)
        }
        if (rewriteById.text.includes(victim.content) || rewriteById.text.includes(victim.chatId)) {
            problems.push('response leaked feedback fields')
        }
        assert.equal(problems.length, 0, problems.join('; '))
    })

    await checkStep(running.ready, failures, `${label} PUT using another row's chatId and messageId`, async () => {
        const rewriteWithForeignIds = await httpCall(port, 'PUT', `/api/v1/feedback/${victim.id}`, {
            headers,
            body: {
                rating: 'THUMBS_DOWN',
                content: ATTACK_CONTENT,
                chatId: otherOnSameFlow.chatId,
                messageId: otherOnSameFlow.messageId
            }
        })
        assertUnauthorized(rewriteWithForeignIds.status, rewriteWithForeignIds.text, running.ready)
        await assertStoredFeedbackUnchanged(running.ready)
    })

    await checkStep(running.ready, failures, `${label} PUT swapping the body id for another feedback row`, async () => {
        const rewriteWithSwappedId = await httpCall(port, 'PUT', `/api/v1/feedback/${victim.id}`, {
            headers,
            body: {
                id: otherOnSameFlow.id,
                rating: 'THUMBS_DOWN',
                content: ATTACK_CONTENT,
                chatId: victim.chatId,
                messageId: victim.messageId
            }
        })
        assertUnauthorized(rewriteWithSwappedId.status, rewriteWithSwappedId.text, running.ready)
        await assertStoredFeedbackUnchanged(running.ready)
    })

    await checkStep(running.ready, failures, `${label} PUT feedback on a non-public chatflow`, async () => {
        const rewritePrivate = await httpCall(port, 'PUT', `/api/v1/feedback/${running.ready.privateFlowFeedback.id}`, {
            headers,
            body: { rating: 'THUMBS_UP', content: ATTACK_CONTENT }
        })
        assertUnauthorized(rewritePrivate.status, rewritePrivate.text, running.ready)
        await assertStoredFeedbackUnchanged(running.ready)
    })

    return failures
}

test('unauthenticated callers cannot read or rewrite feedback when basic auth is enabled', { timeout: 120000 }, async () => {
    const running = await startServer(true)
    try {
        const { port, publicChatflowId, victim } = running.ready

        const protectedRoute = await httpCall(port, 'GET', '/api/v1/chatflows')
        assert.equal(protectedRoute.status, 401)

        const publicChatflow = await httpCall(port, 'GET', `/api/v1/public-chatflows/${publicChatflowId}`)
        assert.equal(publicChatflow.status, 200)
        assert.equal(JSON.parse(publicChatflow.text).id, publicChatflowId)

        const failures = [
            ...(await exerciseUnauthorizedFeedback(running, {}, 'no credentials')),
            ...(await exerciseUnauthorizedFeedback(running, { 'x-request-from': 'internal' }, 'internal header')),
            ...(await exerciseUnauthorizedFeedback(
                running,
                { authorization: basicAuthHeader(PLACEHOLDER_USER, 'placeholder-wrong-password') },
                'wrong basic auth'
            ))
        ]
        assert.equal(failures.length, 0, failures.join('\n'))

        const adminRead = await httpCall(port, 'GET', `/api/v1/feedback/${publicChatflowId}`, {
            headers: { authorization: basicAuthHeader(PLACEHOLDER_USER, PLACEHOLDER_PASSWORD) }
        })
        assert.equal(adminRead.status, 200)
        assert.equal(adminRead.text.includes(victim.content), true)

        const createdMessageId = randomUUID()
        const created = await httpCall(port, 'POST', '/api/v1/feedback', {
            body: {
                chatflowid: publicChatflowId,
                chatId: `new-chat-${randomUUID()}`,
                messageId: createdMessageId,
                rating: 'THUMBS_UP',
                content: 'new-public-rating'
            }
        })
        assert.equal(created.status, 200, created.text)
        const rows = await allRows(running.ready.databaseFile)
        assert.equal(
            rows.some((row) => row.messageId === createdMessageId),
            true
        )
        await assertStoredFeedbackUnchanged(running.ready)
    } finally {
        stopServer(running)
    }
})

test('unauthenticated callers cannot read or rewrite feedback when only API keys are configured', { timeout: 120000 }, async () => {
    const running = await startServer(false)
    try {
        const { port } = running.ready

        const protectedRoute = await httpCall(port, 'GET', '/api/v1/chatflows')
        assert.equal(protectedRoute.status, 401)

        const internalBypassOnOtherRoute = await httpCall(port, 'GET', '/api/v1/chatflows', {
            headers: { 'x-request-from': 'internal' }
        })
        assert.equal(internalBypassOnOtherRoute.status, 200)

        const failures = [
            ...(await exerciseUnauthorizedFeedback(running, {}, 'no credentials')),
            ...(await exerciseUnauthorizedFeedback(running, { 'x-request-from': 'internal' }, 'internal header'))
        ]
        assert.equal(failures.length, 0, failures.join('\n'))

        const createdMessageId = randomUUID()
        const created = await httpCall(port, 'POST', `/api/v1/feedback/${running.ready.publicChatflowId}`, {
            body: {
                chatflowid: running.ready.publicChatflowId,
                chatId: `new-chat-${randomUUID()}`,
                messageId: createdMessageId,
                rating: 'THUMBS_DOWN',
                content: 'new-public-rating'
            }
        })
        assert.equal(created.status, 200, created.text)
        const rows = await allRows(running.ready.databaseFile)
        assert.equal(
            rows.some((row) => row.messageId === createdMessageId),
            true
        )
    } finally {
        stopServer(running)
    }
})

/**
 * Spec for unauthenticated access to the Bull Board dashboard mounted at
 * /admin/queues when MODE=queue.
 *
 * These tests fail while the dashboard answers without the same authentication
 * as the admin API. They pass once that path rejects anonymous callers.
 *
 * Run from packages/server:
 *   node -r ./test/queue/preload.cjs -r ts-node/register/transpile-only --test --test-concurrency=1 ./test/queue/bullBoardAuth.spec.ts
 *
 * Redis must be listening on 127.0.0.1:6379.
 */
import assert from 'assert/strict'
import { spawn } from 'child_process'
import fs from 'fs'
import path from 'path'
import { test } from 'node:test'
import { omit } from 'lodash'
import { Job, Queue } from 'bullmq'

const authCase = process.env.BULL_BOARD_CASE || ''

const QUESTION_MARKER = 'prediction-question-marker'
const FILE_MARKER = 'uploaded-file-base64-marker'
const OVERRIDE_MARKER = 'override-config-marker'
const CHATFLOW_MARKER = 'chatflow-definition-marker'
const ANSWER_MARKER = 'prediction-answer-marker'
const WAITING_MARKER = 'waiting-prediction-question-marker'
const UPSERT_MARKER = 'upsert-document-marker'
const DELAYED_MARKER = 'delayed-job-question-marker'
const FAILED_MARKER = 'failed-job-question-marker'
const OMITTED_MARKER = 'omitted-component-nodes-marker'

if (!authCase) {
    test('basic auth configuration', async () => {
        await runCase('basic')
    })

    test('API key configuration', async () => {
        await runCase('apikey')
    })
} else {
    runAuthCase().then(
        () => process.exit(0),
        (error) => {
            console.error(error)
            process.exit(1)
        }
    )
}

async function runAuthCase() {
            // ts-node transpile-only emits Object for string-union columns. The compiled
            // server emits String, which sqlite stores as varchar. Match that mapping.
            const sqliteDriver = require('typeorm/driver/sqlite-abstract/AbstractSqliteDriver')
            const originalNormalize = sqliteDriver.AbstractSqliteDriver.prototype.normalizeType
            sqliteDriver.AbstractSqliteDriver.prototype.normalizeType = function (column: { type?: unknown }) {
                if (column.type === Object) return 'varchar'
                return originalNormalize.call(this, column)
            }

            const server = await import('../../src/index')
            const { OMIT_QUEUE_JOB_DATA } = await import('../../src/utils/constants')
            const { generateAPIKey, generateSecretHash } = await import('../../src/utils/apiKey')
            const apiKey = await seedApiKey(generateAPIKey, generateSecretHash)

            let app: any
            try {
                await server.start()
                app = server.getInstance()
                assert.ok(app?.queueManager, 'queue mode did not mount QueueManager')
                await waitForServer()

                const prediction = app.queueManager.getQueue('prediction')
                const upsert = app.queueManager.getQueue('upsert')
                const predictionName = prediction.getQueueName()
                const upsertName = upsert.getQueueName()
                await prediction.getQueue().obliterate({ force: true })
                await upsert.getQueue().obliterate({ force: true })

                prediction.processJob = async (data: any) => {
                    if (data?.failForRetryTest) {
                        throw new Error('intentional failure for retry coverage')
                    }
                    return { text: ANSWER_MARKER, question: data?.incomingInput?.question }
                }
                const worker = prediction.createWorker(1)

                const completed = await prediction.addJob(
                    predictionPayload(OMIT_QUEUE_JOB_DATA, 'completed-prediction', QUESTION_MARKER)
                )
                const completedResult = await completed.waitUntilFinished(prediction.getQueueEvents(), 20000)
                assert.equal(completedResult?.text, ANSWER_MARKER)

                const upsertJob = await upsert.addJob(upsertPayload(OMIT_QUEUE_JOB_DATA, 'waiting-upsert'))
                assert.equal(await upsertJob.getState(), 'waiting')

                const listPath = queueListPath(predictionName, upsertName)
                const markers = [
                    QUESTION_MARKER,
                    FILE_MARKER,
                    OVERRIDE_MARKER,
                    CHATFLOW_MARKER,
                    ANSWER_MARKER,
                    UPSERT_MARKER
                ]

                const anonymousDashboard = await call('GET', '/admin/queues')
                assertDenied(anonymousDashboard, 'GET /admin/queues', markers)

                const anonymousQueuePage = await call('GET', `/admin/queues/queue/${encodeURIComponent(predictionName)}`)
                assertDenied(anonymousQueuePage, 'GET /admin/queues/queue/:queueName', markers)

                const anonymousList = await call('GET', listPath)
                assertDenied(anonymousList, 'GET /admin/queues/api/queues', markers)

                const anonymousLogs = await call(
                    'GET',
                    `/admin/queues/api/queues/${encodeURIComponent(predictionName)}/${completed.id}/logs`
                )
                assertDenied(anonymousLogs, 'GET /admin/queues/api/queues/:queue/:id/logs', markers)

                const anonymousStatic = await call('GET', '/admin/queues/static/main.2fb0e652282526b8dad0.css')
                assertDenied(anonymousStatic, 'GET /admin/queues/static', markers)

                const authorizedList = await call('GET', listPath, authorizedHeaders(apiKey))
                assert.equal(
                    authorizedList.status,
                    200,
                    `authorized queue list was rejected: ${authorizedList.status} ${snippet(authorizedList.text)}`
                )
                for (const marker of markers) {
                    assert.ok(
                        authorizedList.text.includes(marker),
                        `authorized queue list is missing ${marker}`
                    )
                }
                assert.equal(
                    authorizedList.text.includes(OMITTED_MARKER),
                    false,
                    'component nodes stripped before addJob were stored in the job'
                )

                const wrongCreds = await call('GET', listPath, wrongHeaders())
                assertDenied(wrongCreds, 'GET /admin/queues/api/queues with wrong credentials', markers)

                const protectedApi = await call('GET', '/api/v1/chatflows')
                assert.equal(
                    protectedApi.status,
                    401,
                    `admin API without credentials returned ${protectedApi.status}, so this process is not enforcing authentication`
                )

                await worker.pause()

                const waiting = await prediction.addJob(
                    predictionPayload(OMIT_QUEUE_JOB_DATA, 'waiting-prediction', WAITING_MARKER)
                )
                assert.equal(await waiting.getState(), 'waiting')
                const waitingList = await call('GET', listPath)
                assertDenied(waitingList, 'GET waiting prediction job', [WAITING_MARKER])

                const cleanWaiting = await call(
                    'PUT',
                    `/admin/queues/api/queues/${encodeURIComponent(predictionName)}/${waiting.id}/clean`
                )
                assertDenied(cleanWaiting, 'PUT clean waiting prediction job', [WAITING_MARKER])
                assertHolds(await jobStillThere(prediction.getQueue(), waiting.id), 'unauthenticated clean removed a waiting prediction job')

                const cleanUpsert = await call(
                    'PUT',
                    `/admin/queues/api/queues/${encodeURIComponent(upsertName)}/${upsertJob.id}/clean`
                )
                assertDenied(cleanUpsert, 'PUT clean upsert job', [UPSERT_MARKER])
                assertHolds(await jobStillThere(upsert.getQueue(), upsertJob.id), 'unauthenticated clean removed an upsert job')

                const delayed = await prediction.getQueue().add(
                    'delayed-prediction',
                    { incomingInput: { question: DELAYED_MARKER }, chatflow: { flowData: CHATFLOW_MARKER } },
                    { delay: 600000, jobId: 'delayed-prediction-job' }
                )
                assert.equal(await delayed.getState(), 'delayed')
                const promote = await call(
                    'PUT',
                    `/admin/queues/api/queues/${encodeURIComponent(predictionName)}/${delayed.id}/promote`
                )
                assertDenied(promote, 'PUT promote delayed job', [DELAYED_MARKER])
                await assertState(delayed, 'delayed', 'unauthenticated promote moved a delayed job')

                const cleanDelayed = await call(
                    'PUT',
                    `/admin/queues/api/queues/${encodeURIComponent(predictionName)}/clean/delayed`
                )
                assertDenied(cleanDelayed, 'PUT clean delayed jobs', [DELAYED_MARKER])
                await assertState(delayed, 'delayed', 'unauthenticated clean/delayed removed a delayed job')

                await worker.resume()
                const failed = await prediction.getQueue().add(
                    'failed-prediction',
                    { failForRetryTest: true, incomingInput: { question: FAILED_MARKER } },
                    { jobId: 'failed-prediction-job', removeOnFail: false }
                )
                await failed.waitUntilFinished(prediction.getQueueEvents(), 20000).catch(() => undefined)
                await assertState(failed, 'failed', 'failed job was not left in the failed set')

                const retryFailed = await call(
                    'PUT',
                    `/admin/queues/api/queues/${encodeURIComponent(predictionName)}/${failed.id}/retry`
                )
                assertDenied(retryFailed, 'PUT retry failed job', [FAILED_MARKER])
                await assertState(failed, 'failed', 'unauthenticated retry re-queued a failed job')

                const retryCompleted = await call(
                    'PUT',
                    `/admin/queues/api/queues/${encodeURIComponent(predictionName)}/${completed.id}/retry`
                )
                assertDenied(retryCompleted, 'PUT retry completed job', [QUESTION_MARKER, ANSWER_MARKER])
                await assertState(completed, 'completed', 'unauthenticated retry changed a completed job')
                const completedAfterRetry = await Job.fromId(prediction.getQueue(), completed.id as string)
                assert.ok(
                    JSON.stringify(completedAfterRetry?.returnvalue ?? '').includes(ANSWER_MARKER),
                    'completed job lost its stored answer'
                )

                const retryAll = await call(
                    'PUT',
                    `/admin/queues/api/queues/${encodeURIComponent(predictionName)}/retry`
                )
                assertDenied(retryAll, 'PUT retry all', [FAILED_MARKER])
                await assertState(failed, 'failed', 'unauthenticated retry-all re-queued a failed job')

                const cleanFailed = await call(
                    'PUT',
                    `/admin/queues/api/queues/${encodeURIComponent(predictionName)}/clean/failed`
                )
                assertDenied(cleanFailed, 'PUT clean failed jobs', [FAILED_MARKER])
                await assertState(failed, 'failed', 'unauthenticated clean/failed removed a failed job')

                // Bull Board's bulk clean uses a 5000ms grace. Age the completed
                // job past that grace so a missing auth check actually deletes it.
                await delay(5200)
                const cleanCompleted = await call(
                    'PUT',
                    `/admin/queues/api/queues/${encodeURIComponent(predictionName)}/clean/completed`
                )
                assertDenied(cleanCompleted, 'PUT clean completed jobs', [QUESTION_MARKER, ANSWER_MARKER])
                assertHolds(
                    await jobStillThere(prediction.getQueue(), completed.id),
                    'unauthenticated clean/completed removed a completed prediction job'
                )
            } finally {
                if (app) await shutdown(app)
            }
}

function runCase(caseName: string): Promise<void> {
    const serverDir = path.resolve(__dirname, '../..')
    return new Promise((resolve, reject) => {
        const child = spawn(
            process.execPath,
            [
                '-r',
                path.join(__dirname, 'preload.cjs'),
                '-r',
                'ts-node/register/transpile-only',
                __filename
            ],
            {
                cwd: serverDir,
                env: { ...process.env, BULL_BOARD_CASE: caseName },
                stdio: 'inherit'
            }
        )
        child.on('exit', (code) => {
            if (code === 0) resolve()
            else reject(new Error(`${caseName} case exited with code ${code}`))
        })
    })
}

async function seedApiKey(generateAPIKey: () => string, generateSecretHash: (apiKey: string) => string): Promise<string> {
    const apiKey = generateAPIKey()
    const record = {
        keyName: 'queue-dashboard-test',
        apiKey,
        apiSecret: generateSecretHash(apiKey),
        createdAt: '01-Jan-26',
        id: 'queue-dashboard-test-key'
    }
    const file = process.env.APIKEY_PATH ? path.join(process.env.APIKEY_PATH, 'api.json') : ''
    await fs.promises.writeFile(file, JSON.stringify([record]), 'utf8')
    return apiKey
}

function predictionPayload(omitFields: string[], id: string, question: string) {
    return omit(
        {
            id,
            incomingInput: {
                question,
                overrideConfig: { systemMessage: OVERRIDE_MARKER },
                uploads: [{ data: FILE_MARKER, name: 'note.txt', mime: 'text/plain', type: 'file' }]
            },
            chatflow: {
                id: 'chatflow-1',
                name: 'Support bot',
                flowData: JSON.stringify({ nodes: [{ id: 'n1', data: { label: CHATFLOW_MARKER } }] })
            },
            chatId: `chat-${id}`,
            baseURL: 'http://127.0.0.1',
            isInternal: false,
            files: [],
            componentNodes: { label: OMITTED_MARKER },
            appDataSource: { label: OMITTED_MARKER },
            sseStreamer: { label: OMITTED_MARKER },
            telemetry: { label: OMITTED_MARKER },
            cachePool: { label: OMITTED_MARKER }
        },
        omitFields
    )
}

function upsertPayload(omitFields: string[], id: string) {
    return omit(
        {
            id,
            storeId: 'store-1',
            docId: 'doc-1',
            documentContent: UPSERT_MARKER,
            chatflow: { id: 'chatflow-upsert', flowData: JSON.stringify({ nodes: [{ data: { label: CHATFLOW_MARKER } }] }) },
            componentNodes: { label: OMITTED_MARKER },
            appDataSource: { label: OMITTED_MARKER },
            sseStreamer: { label: OMITTED_MARKER },
            telemetry: { label: OMITTED_MARKER },
            cachePool: { label: OMITTED_MARKER }
        },
        omitFields
    )
}

function queueListPath(predictionName: string, upsertName: string): string {
    const params = new URLSearchParams()
    params.set(predictionName, 'latest')
    params.set(upsertName, 'latest')
    return `/admin/queues/api/queues?${params.toString()}`
}

function authorizedHeaders(apiKey: string): Record<string, string> {
    if (authCase === 'basic') {
        const token = Buffer.from(`${process.env.FLOWISE_USERNAME}:${process.env.FLOWISE_PASSWORD}`).toString('base64')
        return {
            'x-request-from': 'internal',
            authorization: `Basic ${token}`
        }
    }
    return { authorization: `Bearer ${apiKey}` }
}

function wrongHeaders(): Record<string, string> {
    if (authCase === 'basic') {
        const token = Buffer.from(`${process.env.FLOWISE_USERNAME}:wrong-placeholder-password`).toString('base64')
        return {
            'x-request-from': 'internal',
            authorization: `Basic ${token}`
        }
    }
    return { authorization: 'Bearer wrong-placeholder-key' }
}

async function call(method: string, urlPath: string, headers: Record<string, string> = {}) {
    const response = await fetch(`http://127.0.0.1:${process.env.PORT}${urlPath}`, { method, headers })
    return { status: response.status, text: await response.text() }
}

function assertHolds(condition: boolean, message: string) {
    assert.ok(condition, message)
}

async function assertState(job: { getState: () => Promise<string> }, expected: string, message: string) {
    assert.equal(await job.getState(), expected, message)
}

function assertDenied(response: { status: number; text: string }, label: string, markers: string[]) {
    assert.equal(response.status, 401, `${label} returned ${response.status}: ${snippet(response.text)}`)
    for (const marker of markers) {
        assert.equal(response.text.includes(marker), false, `${label} leaked ${marker}`)
    }
}

async function jobStillThere(queue: Queue, id: string | undefined): Promise<boolean> {
    if (!id) return false
    const job = await Job.fromId(queue, id)
    return job !== undefined
}

async function waitForServer() {
    const deadline = Date.now() + 20000
    let last = ''
    while (Date.now() < deadline) {
        try {
            const response = await fetch(`http://127.0.0.1:${process.env.PORT}/api/v1/ping`)
            if (response.status === 200) return
            last = `status ${response.status}`
        } catch (error) {
            last = error instanceof Error ? error.message : String(error)
        }
        await delay(100)
    }
    throw new Error(`server did not listen on ${process.env.PORT}: ${last}`)
}

function delay(ms: number) {
    return new Promise((resolve) => setTimeout(resolve, ms))
}

function snippet(text: string): string {
    return text.replace(/\s+/g, ' ').slice(0, 400)
}

async function shutdown(app: any) {
    try {
        await app.stopApp()
    } catch {
        // subscriber may already be closed
    }
    try {
        await app.cachePool?.redisClient?.quit()
    } catch {
        // cache client may already be closed
    }
    try {
        await app.rateLimiterManager?.redisClient?.quit()
    } catch {
        // rate limiter client may already be closed
    }
    const manager = app.queueManager
    if (manager) {
        for (const name of ['prediction', 'upsert'] as const) {
            try {
                const queue = manager.getQueue(name)
                try {
                    const worker = queue.getWorker()
                    if (worker) await worker.close()
                } catch {
                    // this queue has no worker
                }
                try {
                    await queue.redisPublisher?.redisPublisher?.quit()
                } catch {
                    // upsert queue has no publisher
                }
                try {
                    await queue.getQueueEvents().close()
                } catch {
                    // events already closed
                }
                try {
                    await queue.getQueue().close()
                } catch {
                    // queue already closed
                }
            } catch {
                // queue was not registered
            }
        }
        try {
            await manager.getPredictionQueueEventsProducer().close()
        } catch {
            // producer already closed
        }
    }
    const handles = (process as unknown as { _getActiveHandles: () => unknown[] })._getActiveHandles()
    for (const handle of handles) {
        const closable = handle as { close?: () => void; constructor?: { name?: string } }
        if (closable?.constructor?.name === 'Server' && typeof closable.close === 'function') {
            try {
                closable.close()
            } catch {
                // server already closing
            }
        }
    }
}

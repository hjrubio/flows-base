/**
 * Spec for rediss:// certificate verification in queue mode.
 *
 * These tests fail while QueueManager and RateLimiterManager accept a substitute
 * certificate. They pass once those clients reject it.
 *
 * Run from the repository root:
 *   node --import tsx --test packages/server/test/queue/redisTlsVerification.test.ts
 */
const Module = require('module')
const fs = require('fs')
const os = require('os')
const path = require('path')
const tls = require('tls')
const { execFileSync } = require('child_process')
const { once } = require('events')
const test = require('node:test')
const assert = require('node:assert/strict')

const originalLoad = Module._load
Module._load = function (request: string, parent: { filename?: string } | undefined, isMain: boolean) {
    const from = parent && parent.filename ? parent.filename : ''
    if (request === 'flowise-components' || request === 'typeorm') {
        return {}
    }
    if (request === 'bull-board') {
        return {
            createBullBoard() {
                return { router: {} }
            }
        }
    }
    if (request === 'bull-board/bullMQAdapter') {
        return { BullMQAdapter: class BullMQAdapter {} }
    }
    if (from.includes(`${path.sep}QueueManager.`)) {
        if (request === './PredictionQueue') return { PredictionQueue: class PredictionQueue {} }
        if (request === './UpsertQueue') return { UpsertQueue: class UpsertQueue {} }
    }
    if (from.includes(`${path.sep}BaseQueue.`) && request === '../utils/logger') {
        const logger = { info() {}, error() {}, debug() {}, warn() {} }
        return { __esModule: true, default: logger }
    }
    if (
        (from.includes(`${path.sep}rateLimit.`) || from.includes(`${path.sep}CachePool.`)) &&
        request === '../Interface' ||
        request === './Interface'
    ) {
        if (from.includes(`${path.sep}rateLimit.`) || from.includes(`${path.sep}CachePool.`)) {
            return { MODE: { QUEUE: 'queue', MAIN: 'main' } }
        }
    }
    if (from.includes(`${path.sep}rateLimit.`)) {
        if (request === 'express-rate-limit') {
            return { rateLimit: () => (_req: unknown, _res: unknown, next: () => void) => next() }
        }
        if (request === 'rate-limit-redis') return { RedisStore: class RedisStore {} }
        if (request === 'async-mutex') {
            return {
                Mutex: class Mutex {
                    acquire() {
                        return Promise.resolve(() => undefined)
                    }
                }
            }
        }
    }
    return originalLoad.apply(this, arguments)
}

const { QueueEventsProducer } = require('bullmq')
const { BaseQueue } = require('../../src/queue/BaseQueue')
const { QueueManager } = require('../../src/queue/QueueManager')
const { RateLimiterManager } = require('../../src/utils/rateLimit')
const { CachePool } = require('../../src/CachePool')
const { RedisEventPublisher } = require('../../src/queue/RedisEventPublisher')
const { RedisEventSubscriber } = require('../../src/queue/RedisEventSubscriber')

const ENV_KEYS = [
    'MODE',
    'QUEUE_NAME',
    'REDIS_URL',
    'REDIS_HOST',
    'REDIS_PORT',
    'REDIS_USERNAME',
    'REDIS_PASSWORD',
    'REDIS_TLS',
    'REDIS_CERT',
    'REDIS_KEY',
    'REDIS_CA',
    'NODE_TLS_REJECT_UNAUTHORIZED'
]

type Watch = {
    marker: string | null
    acceptedUnauthorized: boolean
    authorizationError: string
    certificateRejected: boolean
    commandNames: string[]
    plaintext: Buffer
    sockets: tls.TLSSocket[]
}

let activeWatch: Watch | null = null
const clientSockets = new Set<tls.TLSSocket>()
const originalConnect = tls.connect
tls.connect = function patchedConnect(...args: unknown[]) {
    const socket = originalConnect.apply(this, args) as tls.TLSSocket
    clientSockets.add(socket)
    socket.on('close', () => clientSockets.delete(socket))
    const watch = activeWatch
    if (watch) {
        socket.on('secureConnect', () => {
            if (!socket.authorized) {
                watch.acceptedUnauthorized = true
                watch.authorizationError = String(socket.authorizationError || '')
            }
        })
        socket.on('error', (err: NodeJS.ErrnoException) => {
            const text = `${err.code || ''} ${err.message || ''}`
            if (/CERT|UNABLE_TO_VERIFY|SELF_SIGNED|ALTNAME|certificate/i.test(text)) {
                watch.certificateRejected = true
            }
        })
    }
    return socket
}

function savedEnv() {
    const saved: Record<string, string | undefined> = {}
    for (const key of ENV_KEYS) saved[key] = process.env[key]
    return saved
}

function restoreEnv(saved: Record<string, string | undefined>) {
    for (const key of ENV_KEYS) {
        if (saved[key] === undefined) delete process.env[key]
        else process.env[key] = saved[key]
    }
}

function resetSingletons() {
    QueueManager.instance = undefined
    RateLimiterManager.instance = undefined
}

function makeCertificate() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flowise-redis-tls-'))
    execFileSync(
        'openssl',
        [
            'req',
            '-x509',
            '-newkey',
            'rsa:2048',
            '-sha256',
            '-days',
            '1',
            '-nodes',
            '-keyout',
            path.join(dir, 'key.pem'),
            '-out',
            path.join(dir, 'cert.pem'),
            '-subj',
            '/CN=redis.internal',
            '-addext',
            'subjectAltName=IP:127.0.0.1'
        ],
        { stdio: 'pipe' }
    )
    return {
        dir,
        key: fs.readFileSync(path.join(dir, 'key.pem')),
        cert: fs.readFileSync(path.join(dir, 'cert.pem'))
    }
}

function findCrlf(buf: Buffer, from: number) {
    for (let i = from; i < buf.length - 1; i++) {
        if (buf[i] === 13 && buf[i + 1] === 10) return i
    }
    return -1
}

function parseCommand(buf: Buffer, offset: number): { parts: string[]; offset: number } | null {
    if (offset >= buf.length || buf[offset] !== 42) return null
    const headerEnd = findCrlf(buf, offset)
    if (headerEnd < 0) return null
    const count = Number(buf.toString('utf8', offset + 1, headerEnd))
    if (!Number.isInteger(count) || count < 0) return null
    let pos = headerEnd + 2
    const parts: string[] = []
    for (let i = 0; i < count; i++) {
        if (pos >= buf.length || buf[pos] !== 36) return null
        const lenEnd = findCrlf(buf, pos)
        if (lenEnd < 0) return null
        const len = Number(buf.toString('utf8', pos + 1, lenEnd))
        pos = lenEnd + 2
        if (len === -1) {
            parts.push('')
            continue
        }
        if (!Number.isInteger(len) || len < 0 || buf.length < pos + len + 2) return null
        parts.push(buf.toString('utf8', pos, pos + len))
        pos += len + 2
    }
    return { parts, offset: pos }
}

function replyTo(socket: tls.TLSSocket, parts: string[]) {
    const name = (parts[0] || '').toUpperCase()
    if (name === 'INFO') {
        const body = 'redis_version:7.2.4\r\nmaxmemory_policy:noeviction\r\n'
        socket.write(`$${Buffer.byteLength(body)}\r\n${body}\r\n`)
        return
    }
    socket.write(':1\r\n')
}

function attachRedis(socket: tls.TLSSocket, watch: Watch) {
    watch.sockets.push(socket)
    let pending = Buffer.alloc(0)
    socket.on('data', (chunk: Buffer) => {
        watch.plaintext = Buffer.concat([watch.plaintext, chunk])
        pending = Buffer.concat([pending, chunk])
        while (pending.length) {
            const parsed = parseCommand(pending, 0)
            if (!parsed) break
            watch.commandNames.push((parsed.parts[0] || '').toUpperCase())
            replyTo(socket, parsed.parts)
            pending = pending.subarray(parsed.offset)
        }
    })
}

async function listenWithSubstituteCertificate(marker: string | null) {
    const material = makeCertificate()
    const watch: Watch = {
        marker,
        acceptedUnauthorized: false,
        authorizationError: '',
        certificateRejected: false,
        commandNames: [],
        plaintext: Buffer.alloc(0),
        sockets: []
    }
    const server = tls.createServer({ key: material.key, cert: material.cert }, (socket: tls.TLSSocket) => {
        attachRedis(socket, watch)
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('TLS stand-in did not bind')
    activeWatch = watch
    return {
        url: `rediss://127.0.0.1:${address.port}`,
        watch,
        async stop() {
            activeWatch = null
            for (const socket of watch.sockets) socket.destroy()
            if (server.listening) {
                await new Promise<void>((resolve) => server.close(() => resolve()))
            }
            fs.rmSync(material.dir, { recursive: true, force: true })
        }
    }
}

function sawMarker(watch: Watch) {
    if (!watch.marker) return false
    return watch.plaintext.includes(Buffer.from(watch.marker))
}

function destroyClientSockets() {
    for (const socket of clientSockets) {
        socket.destroy()
        socket.unref()
    }
    clientSockets.clear()
}

async function untilSettled(watch: Watch) {
    const started = Date.now()
    while (Date.now() - started < 4000) {
        const markerSeen = sawMarker(watch)
        if (watch.certificateRejected && !watch.acceptedUnauthorized) return
        if (watch.acceptedUnauthorized && (markerSeen || !watch.marker)) return
        await new Promise((resolve) => setTimeout(resolve, 25))
    }
}

function useRediss(url: string) {
    delete process.env.REDIS_HOST
    delete process.env.REDIS_PORT
    delete process.env.REDIS_USERNAME
    delete process.env.REDIS_PASSWORD
    delete process.env.REDIS_TLS
    delete process.env.REDIS_CERT
    delete process.env.REDIS_KEY
    delete process.env.REDIS_CA
    process.env.NODE_TLS_REJECT_UNAUTHORIZED = '1'
    process.env.QUEUE_NAME = 'flowise-queue'
    process.env.REDIS_URL = url
}

class ProbeQueue extends BaseQueue {
    constructor(name: string, connection: object) {
        super(name, connection)
    }
    processJob() {
        return Promise.resolve(null)
    }
    getQueueName() {
        return this.queue.name
    }
    getQueue() {
        return this.queue
    }
    enqueue(data: unknown) {
        return this.addJob(data)
    }
}

function jobPayload(question: string) {
    return {
        incomingInput: { question },
        chatflow: { id: 'chatflow-1', name: 'support', flowData: '{"nodes":[]}' },
        chatId: 'chat-1',
        baseURL: 'http://127.0.0.1:3000',
        isInternal: false,
        files: []
    }
}

function refuseMessage(watch: Watch) {
    return `substitute certificate was accepted (${watch.authorizationError || 'unauthorized'}); commands=${watch.commandNames
        .slice(0, 12)
        .join(',')}; questionVisible=${sawMarker(watch)}`
}

test('prediction and upsert queues reject a substitute rediss certificate', { timeout: 15000 }, async () => {
    const predictionQuestion = 'prediction-question-marker-7c1e'
    const upsertQuestion = 'upsert-question-marker-7c1e'
    const standIn = await listenWithSubstituteCertificate(predictionQuestion)
    const env = savedEnv()
    const queues: ProbeQueue[] = []
    let producer: { close: () => Promise<void> } | undefined
    try {
        useRediss(standIn.url)
        resetSingletons()
        const manager = QueueManager.getInstance()
        const connection = manager.getConnection()
        const prediction = new ProbeQueue(`${process.env.QUEUE_NAME}-prediction`, connection)
        const upsert = new ProbeQueue(`${process.env.QUEUE_NAME}-upsertion`, connection)
        queues.push(prediction, upsert)
        prediction.getQueue().on('error', () => undefined)
        upsert.getQueue().on('error', () => undefined)
        prediction.getQueueEvents().on('error', () => undefined)
        upsert.getQueueEvents().on('error', () => undefined)
        const worker = prediction.createWorker(1)
        worker.on('error', () => undefined)
        producer = new QueueEventsProducer(prediction.getQueueName(), { connection: manager.getConnection() })
        producer.on?.('error', () => undefined)
        const track = (pending: Promise<unknown>) => {
            pending.then(
                () => undefined,
                () => undefined
            )
        }
        track(prediction.enqueue(jobPayload(predictionQuestion)))
        track(upsert.enqueue(jobPayload(upsertQuestion)))
        await untilSettled(standIn.watch)
        const upsertVisible = standIn.watch.plaintext.includes(Buffer.from(upsertQuestion))
        const predictionVisible = sawMarker(standIn.watch)
        assert.equal(standIn.watch.acceptedUnauthorized, false, refuseMessage(standIn.watch))
        assert.equal(predictionVisible, false, refuseMessage(standIn.watch))
        assert.equal(upsertVisible, false, refuseMessage(standIn.watch))
        assert.equal(standIn.watch.certificateRejected, true)
    } finally {
        for (const queue of queues) {
            const worker = queue.getWorker?.()
            if (worker) worker.disconnect().catch(() => undefined)
            queue.getQueue().disconnect().catch(() => undefined)
            queue.getQueueEvents().disconnect().catch(() => undefined)
        }
        if (producer) producer.disconnect?.().catch(() => undefined)
        destroyClientSockets()
        resetSingletons()
        restoreEnv(env)
        await standIn.stop()
    }
})

test('rate-limiter queue connections reject a substitute rediss certificate', { timeout: 15000 }, async () => {
    const standIn = await listenWithSubstituteCertificate(null)
    const env = savedEnv()
    let manager: typeof RateLimiterManager.prototype | undefined
    try {
        useRediss(standIn.url)
        process.env.MODE = 'queue'
        resetSingletons()
        manager = RateLimiterManager.getInstance()
        if (manager.redisClient) manager.redisClient.on('error', () => undefined)
        if (manager.queueEvents) manager.queueEvents.on('error', () => undefined)
        if (manager.queueEventsProducer) manager.queueEventsProducer.on('error', () => undefined)
        await untilSettled(standIn.watch)
        assert.equal(standIn.watch.acceptedUnauthorized, false, refuseMessage(standIn.watch))
        assert.equal(standIn.watch.commandNames.length, 0, refuseMessage(standIn.watch))
        assert.equal(standIn.watch.certificateRejected, true)
    } finally {
        if (manager) {
            if (manager.redisClient) manager.redisClient.disconnect()
            if (manager.queueEvents) manager.queueEvents.disconnect().catch(() => undefined)
            if (manager.queueEventsProducer) manager.queueEventsProducer.disconnect().catch(() => undefined)
        }
        destroyClientSockets()
        resetSingletons()
        restoreEnv(env)
        await standIn.stop()
    }
})

test('cache pool and direct rediss URL clients keep certificate verification', { timeout: 15000 }, async () => {
    const standIn = await listenWithSubstituteCertificate(null)
    const env = savedEnv()
    let pool: { redisClient?: { on: Function; disconnect: () => void } } | undefined
    try {
        useRediss(standIn.url)
        process.env.MODE = 'queue'
        pool = new CachePool()
        if (pool.redisClient) pool.redisClient.on('error', () => undefined)
        await untilSettled(standIn.watch)
        assert.equal(standIn.watch.acceptedUnauthorized, false, refuseMessage(standIn.watch))
        assert.equal(standIn.watch.certificateRejected, true)
    } finally {
        if (pool && pool.redisClient) pool.redisClient.disconnect()
        destroyClientSockets()
        restoreEnv(env)
        await standIn.stop()
    }
})

test('queue event pubsub clients keep certificate verification for a rediss URL', { timeout: 15000 }, async () => {
    const standIn = await listenWithSubstituteCertificate(null)
    const env = savedEnv()
    let publisher: { redisPublisher?: { on: Function }; disconnect: () => Promise<void> } | undefined
    let subscriber: { redisSubscriber?: { on: Function }; disconnect: () => Promise<void> } | undefined
    try {
        useRediss(standIn.url)
        publisher = new RedisEventPublisher()
        subscriber = new RedisEventSubscriber({})
        if (publisher.redisPublisher) publisher.redisPublisher.on('error', () => undefined)
        if (subscriber.redisSubscriber) subscriber.redisSubscriber.on('error', () => undefined)
        publisher.connect().catch(() => undefined)
        subscriber.connect().catch(() => undefined)
        await untilSettled(standIn.watch)
        assert.equal(standIn.watch.acceptedUnauthorized, false, refuseMessage(standIn.watch))
        assert.equal(standIn.watch.certificateRejected, true)
    } finally {
        const closeClient = (client?: { disconnect?: () => Promise<unknown> }) => {
            if (!client || !client.disconnect) return Promise.resolve()
            return Promise.race([
                Promise.resolve(client.disconnect()).catch(() => undefined),
                new Promise((resolve) => setTimeout(resolve, 200))
            ])
        }
        destroyClientSockets()
        await Promise.all([closeClient(publisher && publisher.redisPublisher), closeClient(subscriber && subscriber.redisSubscriber)])
        destroyClientSockets()
        restoreEnv(env)
        await standIn.stop()
    }
})

/**
 * Spec for the public attachment upload path traversal.
 *
 * These tests fail while chatflow and chat identifiers are joined into storage
 * paths without a containment check. They pass once a write, read, or delete
 * outside the storage root is rejected before any filesystem change.
 *
 * Run from the repository root:
 *   node --test-concurrency=1 --require ./packages/server/test/preload-attachment-path.cjs --test --test-reporter spec packages/server/test/attachment-path-traversal.test.ts
 */
import assert from 'node:assert/strict'
import fs from 'fs'
import http from 'http'
import os from 'os'
import path from 'path'
import { after, before, describe, test } from 'node:test'
import { App, getInstance, start } from '../src/index'
import { generateSecretHash } from '../src/utils/apiKey'
import {
    addArrayFilesToStorage,
    addBase64FilesToStorage,
    addSingleFileToStorage,
    getFileFromStorage,
    removeFilesFromStorage,
    removeFolderFromStorage,
    removeSpecificFileFromStorage,
    streamStorageFile
} from '../../components/src/storageUtils'

const root = process.env.FLOWISE_ATTACHMENT_TEST_ROOT as string
const storageRoot = process.env.BLOB_STORAGE_PATH as string
const apiKeyFile = path.join(root, 'api.json')
const attackerKey = 'placeholder-attacker-key'
const outsideMarker = 'OUTSIDE_READ_MARKER'

const originalKeyFile = Buffer.from(
    JSON.stringify([
        {
            keyName: 'original',
            apiKey: 'placeholder-original-key',
            apiSecret: 'placeholder-original-secret',
            createdAt: '01-Jan-00',
            id: 'placeholder-original-id'
        }
    ])
)

function plantedKeyFile(): Buffer {
    return Buffer.from(
        JSON.stringify([
            {
                keyName: 'planted',
                apiKey: attackerKey,
                apiSecret: generateSecretHash(attackerKey),
                createdAt: '01-Jan-00',
                id: 'placeholder-planted-id'
            }
        ])
    )
}

function serverPort(): number {
    const server = (global as { __flowiseHttpServer?: http.Server }).__flowiseHttpServer
    const address = server?.address()
    if (!address || typeof address === 'string') {
        throw new Error('test server is not listening')
    }
    return address.port
}

function request(method: string, requestPath: string, body?: Buffer, headers?: Record<string, string>): Promise<{ status: number; body: Buffer }> {
    return new Promise((resolve, reject) => {
        const req = http.request(
            {
                host: '127.0.0.1',
                port: serverPort(),
                method,
                path: requestPath,
                headers
            },
            (res) => {
                const chunks: Buffer[] = []
                res.on('data', (chunk) => chunks.push(chunk))
                res.on('end', () => resolve({ status: res.statusCode || 0, body: Buffer.concat(chunks) }))
            }
        )
        req.on('error', reject)
        req.end(body)
    })
}

function multipart(filename: string, content: Buffer, mimeType: string): { body: Buffer; headers: Record<string, string> } {
    const boundary = '----flowiseattachmenttest'
    const body = Buffer.concat([
        Buffer.from(
            `--${boundary}\r\nContent-Disposition: form-data; name="files"; filename="${filename}"\r\nContent-Type: ${mimeType}\r\n\r\n`
        ),
        content,
        Buffer.from(`\r\n--${boundary}--\r\n`)
    ])
    return {
        body,
        headers: {
            'Content-Type': `multipart/form-data; boundary=${boundary}`,
            'Content-Length': String(body.length)
        }
    }
}

async function adminStatus(): Promise<number> {
    const response = await request('GET', '/api/v1/apikey', undefined, {
        Authorization: `Bearer ${attackerKey}`
    })
    return response.status
}

function assertBytesUnchanged(file: string, expected: Buffer) {
    const actual = fs.readFileSync(file)
    if (actual.length !== expected.length || !actual.equals(expected)) {
        throw new Error(`${path.basename(file)} contents changed`)
    }
}

async function expectNoSideEffect(file: string, before: fs.Stats, action: () => Promise<void>) {
    let changed = false
    const watcher = fs.watch(file, () => {
        changed = true
    })
    try {
        await action()
        await new Promise((resolve) => setTimeout(resolve, 50))
    } finally {
        watcher.close()
    }
    if (changed) {
        throw new Error(`${path.basename(file)} was modified`)
    }
    const after = fs.statSync(file)
    if (before.ino !== after.ino || before.mtimeMs !== after.mtimeMs) {
        throw new Error(`${path.basename(file)} was replaced`)
    }
    assertBytesUnchanged(file, originalKeyFile)
}

async function expectRejectedWithoutTouching(target: string, existedBefore: boolean, action: () => Promise<unknown>) {
    let rejected = false
    try {
        await action()
    } catch {
        rejected = true
    }
    assert.equal(fs.existsSync(target), existedBefore, `${target} existence changed`)
    assert.equal(rejected, true, 'path outside the storage root was accepted')
}

async function expectStreamRejected(chatflowId: string, chatId: string, fileName: string) {
    let rejected = false
    try {
        const opened = await streamStorageFile(chatflowId, chatId, fileName)
        if (opened && typeof (opened as fs.ReadStream).destroy === 'function') {
            ;(opened as fs.ReadStream).destroy()
        }
    } catch {
        rejected = true
    }
    assert.equal(rejected, true, 'streamStorageFile opened a path outside the storage root')
}

async function withHelperStorage(fn: (parent: string, storage: string) => Promise<void>) {
    const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'flowise-storage-helper-'))
    const storage = path.join(parent, 'storage')
    fs.mkdirSync(storage)
    const previous = process.env.BLOB_STORAGE_PATH
    process.env.BLOB_STORAGE_PATH = storage
    try {
        await fn(parent, storage)
    } finally {
        process.env.BLOB_STORAGE_PATH = previous
        fs.rmSync(parent, { recursive: true, force: true })
    }
}

describe('public attachment storage paths', { concurrency: 1 }, () => {
    before(async () => {
        const stub = process.env.FLOWISE_ATTACHMENT_FILE_LOADER as string
        App.prototype.initDatabase = async function () {
            this.nodesPool = {
                componentNodes: {
                    fileLoader: { filePath: stub }
                },
                componentCredentials: {}
            } as typeof this.nodesPool
            this.telemetry = { flush: async () => undefined } as typeof this.telemetry
            this.abortControllerPool = {} as typeof this.abortControllerPool
            this.cachePool = {} as typeof this.cachePool
            this.AppDataSource = {
                getRepository() {
                    return {
                        createQueryBuilder() {
                            return {
                                where() {
                                    return this
                                },
                                async getMany() {
                                    return []
                                }
                            }
                        }
                    }
                }
            } as typeof this.AppDataSource
        }

        fs.writeFileSync(apiKeyFile, originalKeyFile)
        await start()
        const server = (global as { __flowiseHttpServer?: http.Server }).__flowiseHttpServer
        if (!server?.listening) {
            await new Promise((resolve) => server?.once('listening', resolve))
        }
        assert.ok(getInstance())
    })

    after(async () => {
        const server = (global as { __flowiseHttpServer?: http.Server }).__flowiseHttpServer
        if (server) {
            await new Promise((resolve) => server.close(() => resolve(undefined)))
        }
        fs.rmSync(root, { recursive: true, force: true })
    })

    test('a safe attachment upload stays inside the storage root', async () => {
        const chatflowId = '11111111-1111-4111-8111-111111111111'
        const chatId = '22222222-2222-4222-8222-222222222222'
        const payload = multipart('note.txt', Buffer.from('inside-storage-marker'), 'text/plain')
        const response = await request('POST', `/api/v1/attachments/${chatflowId}/${chatId}`, payload.body, payload.headers)
        assert.equal(response.status, 200)
        const saved = path.join(storageRoot, chatflowId, chatId, 'note.txt')
        assert.equal(fs.readFileSync(saved, 'utf8'), 'inside-storage-marker')
        const resolvedRoot = path.resolve(storageRoot) + path.sep
        assert.equal(path.resolve(saved).startsWith(resolvedRoot), true)
    })

    test('encoded dot segments in the attachment URL cannot replace the api key file', async () => {
        fs.writeFileSync(apiKeyFile, originalKeyFile)
        const before = fs.statSync(apiKeyFile)
        const payload = multipart('api.json', plantedKeyFile(), 'application/json')
        assert.equal(await adminStatus(), 401)

        await expectNoSideEffect(apiKeyFile, before, async () => {
            await request('POST', '/api/v1/attachments/..%2F/.', payload.body, payload.headers)
        })
        await expectNoSideEffect(apiKeyFile, before, async () => {
            await request('POST', '/api/v1/attachments/%2E%2E/%2E', payload.body, payload.headers)
        })

        const created = path.join(root, 'outside-new')
        const nested = multipart('note.txt', Buffer.from('nested-outside-marker'), 'text/plain')
        await request('POST', '/api/v1/attachments/..%2Foutside-new/child', nested.body, nested.headers)
        assert.equal(fs.existsSync(created), false)
        assert.equal(await adminStatus(), 401)
    })

    test('the public upload-file route cannot read outside the storage root', async () => {
        const sibling = path.join(root, 'storageEVIL', 'chat')
        fs.mkdirSync(sibling, { recursive: true })
        fs.writeFileSync(path.join(sibling, 'marker.txt'), outsideMarker)
        const response = await request(
            'GET',
            '/api/v1/get-upload-file?chatflowId=../storageEVIL&chatId=chat&fileName=marker.txt'
        )
        assert.equal(response.body.includes(outsideMarker), false)

        const directSibling = path.join(root, 'sibling-marker.txt')
        fs.writeFileSync(directSibling, outsideMarker)
        await expectStreamRejected('..', '.', 'sibling-marker.txt')
        await expectStreamRejected('../storageEVIL', 'chat', 'marker.txt')
    })

    test('storage helpers reject paths that leave the storage root before touching them', async () => {
        await withHelperStorage(async (parent) => {
            const escaped = path.join(parent, 'escaped.txt')
            await expectRejectedWithoutTouching(escaped, false, () =>
                addArrayFilesToStorage('text/plain', Buffer.from('array-marker'), 'escaped.txt', [], '..', '.')
            )
        })

        await withHelperStorage(async (parent) => {
            const escaped = path.join(parent, 'single.txt')
            await expectRejectedWithoutTouching(escaped, false, () =>
                addSingleFileToStorage('text/plain', Buffer.from('single-marker'), 'single.txt', '..', '.')
            )
        })

        await withHelperStorage(async (parent) => {
            const escaped = path.join(parent, 'base64.txt')
            const dataUri = `data:text/plain;base64,${Buffer.from('base64-marker').toString('base64')},name:base64.txt`
            await expectRejectedWithoutTouching(escaped, false, () => addBase64FilesToStorage(dataUri, '..', []))
        })

        await withHelperStorage(async (parent, storage) => {
            const inside = path.join(storage, 'chatflow', 'chat', 'note.txt')
            await addArrayFilesToStorage('text/plain', Buffer.from('kept-inside'), 'note.txt', [], 'chatflow', 'chat')
            assert.equal(fs.readFileSync(inside, 'utf8'), 'kept-inside')

            const outside = path.join(parent, 'readable.txt')
            fs.writeFileSync(outside, 'readable-marker')
            await expectRejectedWithoutTouching(outside, true, () => getFileFromStorage('readable.txt', '..'))
            assert.equal(fs.readFileSync(outside, 'utf8'), 'readable-marker')
        })

        await withHelperStorage(async (parent) => {
            const outside = path.join(parent, 'delete-me.txt')
            fs.writeFileSync(outside, 'delete-marker')
            await expectRejectedWithoutTouching(outside, true, () => removeSpecificFileFromStorage('..', 'delete-me.txt'))
            assert.equal(fs.readFileSync(outside, 'utf8'), 'delete-marker')
        })

        await withHelperStorage(async (parent) => {
            const outside = path.join(parent, 'folder-keep.txt')
            fs.writeFileSync(outside, 'folder-marker')
            let rejected = false
            try {
                await removeFolderFromStorage('..')
            } catch {
                rejected = true
            }
            assert.equal(fs.existsSync(outside), true, 'removeFolderFromStorage deleted a file outside storage')
            assert.equal(rejected, true, 'removeFolderFromStorage accepted a path outside storage')
        })

        await withHelperStorage(async (parent) => {
            const outside = path.join(parent, 'files-keep.txt')
            fs.writeFileSync(outside, 'files-marker')
            let rejected = false
            try {
                await removeFilesFromStorage('..')
            } catch {
                rejected = true
            }
            await new Promise((resolve) => setTimeout(resolve, 500))
            assert.equal(fs.existsSync(outside), true, 'removeFilesFromStorage deleted a file outside storage')
            assert.equal(rejected, true, 'removeFilesFromStorage accepted a path outside storage')
        })
    })
})

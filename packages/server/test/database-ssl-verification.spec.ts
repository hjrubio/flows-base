/**
 * DATABASE_SSL_KEY_BASE64 is the operator-supplied trust anchor for the
 * database connection. These tests connect through DataSource.init() and
 * DataSource.initialize(), the same path the server uses, to a local peer
 * that presents a certificate.
 *
 * They fail while certificate verification is disabled: the client sends the
 * database password to a certificate that DATABASE_SSL_KEY_BASE64 did not sign.
 * They pass once that CA is used as the trust anchor and verification is on.
 *
 * Run from packages/server, with the locked driver versions installed
 * (typeorm 0.3.20, pg 8.11.3, mysql2 3.11.4):
 *
 *   cd packages/server
 *   NODE_PATH=/tmp/ssl-test-deps/node_modules TS_NODE_TRANSPILE_ONLY=1 \
 *   node --require ./test/preload-unrelated.cjs \
 *        --require ts-node/register \
 *        --test --test-timeout 20000 \
 *        test/database-ssl-verification.spec.ts
 *
 * Install those packages with:
 *
 *   npm install --prefix /tmp/ssl-test-deps --ignore-scripts \
 *     typeorm@0.3.20 pg@8.11.3 mysql2@3.11.4 reflect-metadata \
 *     winston dotenv lodash uuid http-status-codes ts-node typescript@5.4.5
 */

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'fs'
import net from 'net'
import os from 'os'
import path from 'path'
import tls from 'tls'
import { after, before, describe, test } from 'node:test'

const PLACEHOLDER_USER = 'placeholder-db-user'
const PLACEHOLDER_DATABASE = 'placeholder-db-name'
const PLACEHOLDER_PASSWORD = 'placeholder-db-password'

const CERT_ERROR_CODES = new Set([
    'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
    'UNABLE_TO_GET_ISSUER_CERT',
    'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
    'DEPTH_ZERO_SELF_SIGNED_CERT',
    'SELF_SIGNED_CERT_IN_CHAIN',
    'CERT_SIGNATURE_FAILURE',
    'CERT_HAS_EXPIRED',
    'ERR_TLS_CERT_ALTNAME_INVALID'
])

type Observation = {
    tlsEstablished: boolean
    passwordAccepted: boolean
}

let workDir = ''
let operatorCaPem = ''
let trustedCert = ''
let trustedKey = ''
let impostorCert = ''
let impostorKey = ''
let dataSourceModule: typeof import('../src/DataSource')

function openssl(args: string[]) {
    const result = spawnSync('openssl', args, { cwd: workDir, encoding: 'utf8' })
    if (result.status !== 0) {
        throw new Error(result.stderr || result.stdout || `openssl ${args.join(' ')} failed`)
    }
}

function makeCertificateAuthority(name: string) {
    openssl([
        'req',
        '-x509',
        '-newkey',
        'rsa:2048',
        '-nodes',
        '-keyout',
        `${name}.key`,
        '-out',
        `${name}.crt`,
        '-days',
        '1',
        '-subj',
        `/CN=${name}`,
        '-addext',
        'basicConstraints=critical,CA:TRUE'
    ])
}

function makeLeaf(caName: string, leafName: string) {
    const extFile = path.join(workDir, `${leafName}.ext`)
    // pg 8.11.3 omits servername for an IP host, and Node then checks "localhost".
    // The leaf name has to be that checked name so a CA mismatch is the only difference.
    fs.writeFileSync(extFile, 'subjectAltName=DNS:localhost\nbasicConstraints=CA:FALSE\n')
    openssl([
        'req',
        '-newkey',
        'rsa:2048',
        '-nodes',
        '-keyout',
        `${leafName}.key`,
        '-out',
        `${leafName}.csr`,
        '-subj',
        '/CN=127.0.0.1'
    ])
    openssl([
        'x509',
        '-req',
        '-in',
        `${leafName}.csr`,
        '-CA',
        `${caName}.crt`,
        '-CAkey',
        `${caName}.key`,
        '-CAcreateserial',
        '-out',
        `${leafName}.crt`,
        '-days',
        '1',
        '-extfile',
        extFile
    ])
}

function readExact(socket: net.Socket, length: number): Promise<Buffer> {
    return new Promise((resolve, reject) => {
        const chunks: Buffer[] = []
        let received = 0
        const fail = (error: Error) => {
            socket.off('readable', onReadable)
            socket.off('error', onError)
            socket.off('end', onEnd)
            reject(error)
        }
        const onError = (error: Error) => fail(error)
        const onEnd = () => fail(new Error(`connection closed after ${received} of ${length} bytes`))
        const onReadable = () => {
            while (received < length) {
                const chunk = socket.read(length - received) as Buffer | null
                if (chunk === null) return
                chunks.push(chunk)
                received += chunk.length
            }
            socket.off('readable', onReadable)
            socket.off('error', onError)
            socket.off('end', onEnd)
            resolve(Buffer.concat(chunks, length))
        }
        socket.on('readable', onReadable)
        socket.on('error', onError)
        socket.on('end', onEnd)
        onReadable()
    })
}

function waitForSecure(socket: tls.TLSSocket): Promise<void> {
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            reject(new Error('TLS handshake timed out'))
        }, 4000)
        const finish = (error?: Error) => {
            clearTimeout(timer)
            socket.off('secure', onSecure)
            socket.off('error', onError)
            if (error) reject(error)
            else resolve()
        }
        const onSecure = () => finish()
        const onError = (error: Error) => finish(error)
        socket.on('secure', onSecure)
        socket.on('error', onError)
    })
}

function upgradeServer(socket: net.Socket, cert: string, key: string): tls.TLSSocket {
    return new tls.TLSSocket(socket, {
        isServer: true,
        secureContext: tls.createSecureContext({ cert, key })
    })
}

async function acceptPostgres(socket: net.Socket, cert: string, key: string, observation: Observation) {
    const header = await readExact(socket, 8)
    assert.equal(header.readInt32BE(0), 8)
    assert.equal(header.readInt32BE(4), 80877103)
    socket.write('S')
    const secure = upgradeServer(socket, cert, key)
    await waitForSecure(secure)
    observation.tlsEstablished = true

    const lengthBuffer = await readExact(secure, 4)
    const length = lengthBuffer.readInt32BE(0)
    const body = await readExact(secure, length - 4)
    // pg-protocol serializer.js writes the 3.0 protocol version, then C-string pairs.
    let offset = 4
    const startup = new Map<string, string>()
    while (offset < body.length) {
        const keyEnd = body.indexOf(0, offset)
        if (keyEnd <= offset) break
        const key = body.toString('utf8', offset, keyEnd)
        offset = keyEnd + 1
        const valueEnd = body.indexOf(0, offset)
        if (valueEnd < 0) break
        startup.set(key, body.toString('utf8', offset, valueEnd))
        offset = valueEnd + 1
    }
    if (startup.get('user') !== PLACEHOLDER_USER || startup.get('database') !== PLACEHOLDER_DATABASE) {
        throw new Error(`unexpected startup parameters: ${JSON.stringify(Object.fromEntries(startup))}`)
    }

    const authentication = Buffer.alloc(9)
    authentication[0] = 82
    authentication.writeInt32BE(8, 1)
    authentication.writeInt32BE(3, 5)
    secure.write(authentication)

    const code = await readExact(secure, 1)
    assert.equal(code[0], 112)
    const passwordLength = (await readExact(secure, 4)).readInt32BE(0)
    const passwordBody = await readExact(secure, passwordLength - 4)
    const password = passwordBody.subarray(0, passwordBody.length - 1).toString('utf8')
    observation.passwordAccepted = password === PLACEHOLDER_PASSWORD
    secure.destroy()
}

async function acceptMysql(socket: net.Socket, cert: string, key: string, observation: Observation) {
    const mysql2Root = path.dirname(require.resolve('mysql2/package.json'))
    const Handshake = require(path.join(mysql2Root, 'lib/packets/handshake.js'))
    const HandshakeResponse = require(path.join(mysql2Root, 'lib/packets/handshake_response.js'))
    const Packet = require(path.join(mysql2Root, 'lib/packets/packet.js'))
    const ClientConstants = require(path.join(mysql2Root, 'lib/constants/client.js'))
    const auth41 = require(path.join(mysql2Root, 'lib/auth_41.js'))
    const crypto = require('crypto') as typeof import('crypto')

    const authPluginData1 = crypto.randomBytes(8)
    const authPluginData2 = crypto.randomBytes(12)
    const handshake = new Handshake({
        protocolVersion: 10,
        serverVersion: '8.0.36',
        connectionId: 1,
        capabilityFlags:
            ClientConstants.SSL |
            ClientConstants.PROTOCOL_41 |
            ClientConstants.SECURE_CONNECTION |
            ClientConstants.PLUGIN_AUTH |
            ClientConstants.PLUGIN_AUTH_LENENC_CLIENT_DATA |
            ClientConstants.CONNECT_WITH_DB,
        authPluginData1,
        authPluginData2,
        characterSet: 45,
        statusFlags: 2
    })
    const hello = handshake.toPacket(0)
    hello.writeHeader(0)
    socket.write(hello.buffer)

    const sslHeader = await readExact(socket, 4)
    const sslPayloadLength = sslHeader[0] | (sslHeader[1] << 8) | (sslHeader[2] << 16)
    await readExact(socket, sslPayloadLength)

    const secure = upgradeServer(socket, cert, key)
    await waitForSecure(secure)
    observation.tlsEstablished = true

    const responseHeader = await readExact(secure, 4)
    const responseLength = responseHeader[0] | (responseHeader[1] << 8) | (responseHeader[2] << 16)
    const responsePayload = await readExact(secure, responseLength)
    const framed = Buffer.concat([responseHeader, responsePayload])
    const packet = new Packet(responseHeader[3], framed, 0, framed.length)
    const reply = HandshakeResponse.fromPacket(packet)
    const passwordSha = crypto.createHash('sha1').update(PLACEHOLDER_PASSWORD, 'utf8').digest()
    const doubleSha = crypto.createHash('sha1').update(passwordSha).digest()
    observation.passwordAccepted = auth41.verifyToken(authPluginData1, authPluginData2, reply.authToken, doubleSha) === true
    assert.equal(reply.user, PLACEHOLDER_USER)
    assert.equal(reply.database, PLACEHOLDER_DATABASE)
    secure.destroy()
}

function listen(handler: (socket: net.Socket) => Promise<void>): Promise<{ port: number; close: () => void }> {
    const server = net.createServer((socket) => {
        socket.on('error', () => undefined)
        handler(socket).catch(() => {
            socket.destroy()
        })
    })
    return new Promise((resolve, reject) => {
        server.once('error', reject)
        server.listen(0, '127.0.0.1', () => {
            const address = server.address()
            if (address === null || typeof address === 'string') {
                reject(new Error('test server did not bind to a TCP port'))
                return
            }
            resolve({
                port: address.port,
                close: () => server.close()
            })
        })
    })
}

function errorText(error: unknown): string {
    const parts: string[] = []
    const seen = new Set<unknown>()
    const visit = (value: unknown) => {
        if (value === null || value === undefined || seen.has(value)) return
        if (typeof value !== 'object') {
            parts.push(String(value))
            return
        }
        seen.add(value)
        const record = value as { message?: unknown; code?: unknown; cause?: unknown; errors?: unknown }
        if (record.code) parts.push(String(record.code))
        if (record.message) parts.push(String(record.message))
        visit(record.cause)
        if (Array.isArray(record.errors)) record.errors.forEach(visit)
        for (const key of ['driverError', 'originalError', 'parent', 'error']) {
            visit((record as Record<string, unknown>)[key])
        }
    }
    visit(error)
    return parts.join('\n')
}

function isCertificateVerificationError(error: unknown): boolean {
    const seen = new Set<unknown>()
    const visit = (value: unknown): boolean => {
        if (value === null || value === undefined || seen.has(value) || typeof value !== 'object') return false
        seen.add(value)
        const record = value as { code?: unknown; message?: unknown; cause?: unknown; errors?: unknown }
        if (typeof record.code === 'string' && CERT_ERROR_CODES.has(record.code)) return true
        if (typeof record.message === 'string' && /unable to verify the first certificate|self[- ]signed certificate|certificate verify failed|altname/i.test(record.message)) {
            return true
        }
        if (visit(record.cause)) return true
        if (Array.isArray(record.errors) && record.errors.some(visit)) return true
        for (const key of ['driverError', 'originalError', 'parent', 'error']) {
            if (visit((record as Record<string, unknown>)[key])) return true
        }
        return false
    }
    return visit(error)
}

async function connect(databaseType: 'postgres' | 'mysql' | 'mariadb', cert: string, key: string) {
    const observation: Observation = { tlsEstablished: false, passwordAccepted: false }
    const endpoint = await listen((socket) => {
        if (databaseType === 'postgres') return acceptPostgres(socket, cert, key, observation)
        return acceptMysql(socket, cert, key, observation)
    })

    process.env.DATABASE_TYPE = databaseType
    process.env.DATABASE_HOST = '127.0.0.1'
    process.env.DATABASE_PORT = String(endpoint.port)
    process.env.DATABASE_USER = PLACEHOLDER_USER
    process.env.DATABASE_NAME = PLACEHOLDER_DATABASE
    process.env.DATABASE_PASSWORD = PLACEHOLDER_PASSWORD
    process.env.DATABASE_SSL_KEY_BASE64 = Buffer.from(operatorCaPem, 'utf8').toString('base64')
    delete process.env.DATABASE_SSL
    delete process.env.PGSSLMODE
    delete process.env.PGSSLROOTCERT

    let clientError: unknown = null
    let sslOption: unknown
    try {
        await dataSourceModule.init()
        const dataSource = dataSourceModule.getDataSource()
        sslOption = (dataSource.options as { ssl?: unknown }).ssl
        try {
            await dataSource.initialize()
        } catch (error) {
            clientError = error
        } finally {
            if (dataSource.isInitialized) await dataSource.destroy()
        }
    } finally {
        endpoint.close()
    }

    return { observation, clientError, sslOption }
}

describe('database CA from DATABASE_SSL_KEY_BASE64', { concurrency: false }, () => {
    before(async () => {
        workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flowise-db-ssl-'))
        const home = path.join(workDir, 'home')
        fs.mkdirSync(home)
        process.env.HOME = home
        process.env.LOG_PATH = path.join(workDir, 'logs')
        process.env.STORAGE_TYPE = 'local'
        process.env.DISABLE_FLOWISE_TELEMETRY = 'true'
        delete process.env.SECRETKEY_STORAGE_TYPE
        fs.mkdirSync(process.env.LOG_PATH)

        makeCertificateAuthority('operator-ca')
        makeCertificateAuthority('attacker-ca')
        makeLeaf('operator-ca', 'trusted')
        makeLeaf('attacker-ca', 'impostor')
        operatorCaPem = fs.readFileSync(path.join(workDir, 'operator-ca.crt'), 'utf8')
        trustedCert = fs.readFileSync(path.join(workDir, 'trusted.crt'), 'utf8')
        trustedKey = fs.readFileSync(path.join(workDir, 'trusted.key'), 'utf8')
        impostorCert = fs.readFileSync(path.join(workDir, 'impostor.crt'), 'utf8')
        impostorKey = fs.readFileSync(path.join(workDir, 'impostor.key'), 'utf8')

        dataSourceModule = await import('../src/DataSource')
    })

    after(() => {
        fs.rmSync(workDir, { recursive: true, force: true })
    })

    for (const databaseType of ['postgres', 'mysql', 'mariadb'] as const) {
        test(`${databaseType} rejects a server certificate that DATABASE_SSL_KEY_BASE64 did not sign`, async () => {
            const { observation, clientError, sslOption } = await connect(databaseType, impostorCert, impostorKey)
            assert.equal(typeof sslOption, 'object')
            assert.ok(sslOption)
            assert.ok(Buffer.isBuffer((sslOption as { ca?: unknown }).ca))
            assert.equal(observation.passwordAccepted, false)
            assert.equal(observation.tlsEstablished, false)
            assert.ok(clientError, 'the client should fail the connection')
            assert.ok(
                isCertificateVerificationError(clientError),
                `expected certificate verification to fail, received:\n${errorText(clientError)}`
            )
        })

        test(`${databaseType} accepts a server certificate signed by DATABASE_SSL_KEY_BASE64`, async () => {
            const { observation, clientError } = await connect(databaseType, trustedCert, trustedKey)
            assert.equal(
                observation.passwordAccepted,
                true,
                `the configured CA should authenticate the database before any protocol error:\n${errorText(clientError)}`
            )
            assert.equal(observation.tlsEstablished, true)
        })
    }
})

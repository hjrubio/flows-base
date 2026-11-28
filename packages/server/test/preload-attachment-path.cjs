/**
 * Sets the process environment and TypeScript loader before the path-traversal
 * tests import the server. The server reads storage and API-key paths when its
 * modules load, so those values have to exist before the test file is evaluated.
 */
const fs = require('fs')
const http = require('http')
const os = require('os')
const path = require('path')

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'flowise-attachment-path-'))
const storage = path.join(root, 'storage')
fs.mkdirSync(storage, { recursive: true })
fs.mkdirSync(path.join(root, 'logs'), { recursive: true })

process.env.FLOWISE_ATTACHMENT_TEST_ROOT = root
process.env.BLOB_STORAGE_PATH = storage
process.env.APIKEY_PATH = root
process.env.DATABASE_PATH = path.join(root, 'db')
process.env.SECRETKEY_PATH = root
process.env.LOG_PATH = path.join(root, 'logs')
process.env.APIKEY_STORAGE_TYPE = 'json'
process.env.STORAGE_TYPE = 'local'
process.env.DATABASE_TYPE = 'postgres'
process.env.DATABASE_HOST = '127.0.0.1'
process.env.DATABASE_PORT = '5432'
process.env.DATABASE_USER = 'placeholder'
process.env.DATABASE_PASSWORD = 'placeholder'
process.env.DATABASE_NAME = 'placeholder'
process.env.FLOWISE_USERNAME = 'placeholder-user'
process.env.FLOWISE_PASSWORD = 'placeholder-password'
process.env.HOST = '127.0.0.1'
process.env.PORT = '3000'
delete process.env.MODE
delete process.env.SECRETKEY_STORAGE_TYPE

const stubPath = path.join(root, 'file-loader-stub.cjs')
fs.writeFileSync(
    stubPath,
    [
        'class nodeClass {',
        '  async init() {',
        "    return [{ pageContent: 'placeholder-document' }]",
        '  }',
        '}',
        'module.exports = { nodeClass }',
        ''
    ].join('\n')
)
process.env.FLOWISE_ATTACHMENT_FILE_LOADER = stubPath

require('ts-node').register({
    transpileOnly: true,
    compilerOptions: {
        module: 'commonjs',
        esModuleInterop: true,
        strict: false,
        skipLibCheck: true,
        target: 'es2021',
        experimentalDecorators: true,
        emitDecoratorMetadata: true
    }
})

const Module = require('module')
const resolveFilename = Module._resolveFilename
const componentsEntry = path.resolve(__dirname, '..', '..', 'components', 'src', 'index.ts')
Module._resolveFilename = function (request, parent, isMain, options) {
    if (request === 'flowise-components') {
        return resolveFilename.call(this, componentsEntry, parent, isMain, options)
    }
    return resolveFilename.call(this, request, parent, isMain, options)
}

const listen = http.Server.prototype.listen
http.Server.prototype.listen = function (port, hostname, backlog, callback) {
    const done = typeof hostname === 'function' ? hostname : typeof backlog === 'function' ? backlog : callback
    const server = listen.call(this, 0, '127.0.0.1', done)
    global.__flowiseHttpServer = server
    return server
}

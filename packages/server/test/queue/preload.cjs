/**
 * Test preload for the Bull Board authentication spec.
 * Installs a load hook for flowise-components (its compiled package is not
 * part of this checkout) and points writable paths at a temp directory.
 * The hook is not on the request path under test: queue auth, Bull Board,
 * and BullMQ still run as shipped.
 */
const Module = require('module')
const fs = require('fs')
const os = require('os')
const path = require('path')

const repoRoot = path.resolve(__dirname, '../../../..')
const componentsRoot = path.join(repoRoot, 'packages', 'components')
fs.mkdirSync(path.join(componentsRoot, 'dist', 'nodes'), { recursive: true })
fs.mkdirSync(path.join(componentsRoot, 'dist', 'credentials'), { recursive: true })

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'flowise-bull-board-'))
for (const name of ['logs', 'db', 'keys', 'secrets']) {
    fs.mkdirSync(path.join(tmp, name), { recursive: true })
}

const authCase = process.env.BULL_BOARD_CASE || ''

process.env.MODE = 'queue'
process.env.DISABLE_FLOWISE_TELEMETRY = 'true'
process.env.STORAGE_TYPE = 'none'
process.env.APIKEY_STORAGE_TYPE = 'json'
process.env.REDIS_HOST = '127.0.0.1'
process.env.REDIS_PORT = process.env.REDIS_PORT || '6379'
delete process.env.REDIS_URL
delete process.env.REDIS_PASSWORD
delete process.env.REDIS_USERNAME
process.env.LOG_LEVEL = 'error'
process.env.LOG_PATH = path.join(tmp, 'logs')
process.env.DATABASE_PATH = path.join(tmp, 'db')
process.env.APIKEY_PATH = path.join(tmp, 'keys')
process.env.SECRETKEY_PATH = path.join(tmp, 'secrets')
process.env.QUEUE_NAME = `flowise-bb-${authCase || 'local'}`
process.env.HOST = '127.0.0.1'
process.env.PORT = authCase === 'apikey' ? '3992' : '3991'

delete process.env.FLOWISE_USERNAME
delete process.env.FLOWISE_PASSWORD
if (authCase === 'basic') {
    process.env.FLOWISE_USERNAME = 'placeholder-user'
    process.env.FLOWISE_PASSWORD = 'placeholder-password'
}

const originalLoad = Module._load
Module._load = function (request, parent, isMain) {
    if (request === 'flowise-components') {
        const callable = function flowiseComponentsStub() {
            return undefined
        }
        return new Proxy(callable, {
            get(_target, prop) {
                if (prop === '__esModule') return true
                if (prop === 'then') return undefined
                if (prop === 'default') return callable
                if (typeof prop === 'symbol') return undefined
                return callable
            },
            apply() {
                return undefined
            },
            construct() {
                return {}
            }
        })
    }
    return originalLoad.apply(this, arguments)
}

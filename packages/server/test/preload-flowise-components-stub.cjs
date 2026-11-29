/**
 * Redirect the workspace package before the server loads, and keep logs and the
 * default sqlite file out of the repo. The public-chatflow service imports the
 * package for other operations; this read path must not call it.
 */
process.on('uncaughtExceptionMonitor', (err) => {
    console.error(err && err.stack ? err.stack : err)
})

const Module = require('module')
const fs = require('fs')
const os = require('os')
const path = require('path')

const stubEntry = path.join(__dirname, 'stubs', 'flowise-components')
const originalResolve = Module._resolveFilename

Module._resolveFilename = function (request, parent, isMain, options) {
    if (request === 'flowise-components') {
        return originalResolve.call(this, stubEntry, parent, isMain, options)
    }
    return originalResolve.call(this, request, parent, isMain, options)
}

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'flowise-public-chatflow-'))
process.env.LOG_PATH = path.join(scratch, 'logs')
process.env.DATABASE_PATH = path.join(scratch, 'db')
process.env.APIKEY_PATH = path.join(scratch, 'keys')
process.env.SECRETKEY_PATH = path.join(scratch, 'secrets')
process.env.DISABLE_FLOWISE_TELEMETRY = 'true'
fs.mkdirSync(process.env.LOG_PATH, { recursive: true })
fs.mkdirSync(process.env.DATABASE_PATH, { recursive: true })
fs.mkdirSync(process.env.APIKEY_PATH, { recursive: true })
fs.mkdirSync(process.env.SECRETKEY_PATH, { recursive: true })

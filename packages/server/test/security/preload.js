/**
 * Runs before the suite loads server modules.
 * Points file-based key storage at an empty temp directory so importing the
 * server cannot create a generated key file in the repo or the home directory.
 */
const fs = require('fs')
const os = require('os')
const path = require('path')

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flowise-memory-auth-'))
process.env.APIKEY_PATH = dir
process.env.DATABASE_PATH = dir
process.env.SECRETKEY_PATH = dir
process.env.BLOB_STORAGE_PATH = dir
process.env.DISABLE_FLOWISE_TELEMETRY = 'true'
delete process.env.FLOWISE_USERNAME
delete process.env.FLOWISE_PASSWORD
delete process.env.MODE
fs.writeFileSync(path.join(dir, 'api.json'), '[]')

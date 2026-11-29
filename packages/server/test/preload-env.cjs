const fs = require('fs')
const os = require('os')
const path = require('path')

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'flowise-origin-'))
process.env.HOME = root
process.env.DATABASE_PATH = root
process.env.APIKEY_PATH = root
process.env.SECRETKEY_PATH = root
process.env.DISABLE_FLOWISE_TELEMETRY = 'true'
process.env.MODE = 'main'
delete process.env.FLOWISE_USERNAME
delete process.env.FLOWISE_PASSWORD
delete process.env.FLOWISE_SECRETKEY_OVERWRITE
process.env.NODE_ENV = 'test'

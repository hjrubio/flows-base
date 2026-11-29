'use strict'

/**
 * Load-time stand-ins for modules that DataSource.ts reaches only through
 * unrelated imports (logging helpers, UI credential utilities, telemetry).
 * None of these modules parse the database CA or open the database socket.
 * typeorm, pg, mysql2, and Node's tls module stay on the real packages.
 */

const Module = require('module')
const originalRequire = Module.prototype.require

const stubs = {
    'flowise-components': {},
    'posthog-node': { PostHog: class PostHog {} },
    ioredis: class Redis {},
    'crypto-js': { AES: { encrypt: () => ({ toString: () => '' }) }, enc: { Utf8: {} } },
    multer: function multer() {
        return { single() {}, array() {} }
    },
    'multer-s3': function multerS3() {
        return {}
    },
    's3-streamlogger': { S3StreamLogger: class S3StreamLogger {} },
    '@aws-sdk/client-secrets-manager': {
        CreateSecretCommand: class CreateSecretCommand {},
        GetSecretValueCommand: class GetSecretValueCommand {},
        PutSecretValueCommand: class PutSecretValueCommand {},
        SecretsManagerClient: class SecretsManagerClient {}
    }
}

Module.prototype.require = function (id) {
    if (Object.prototype.hasOwnProperty.call(stubs, id)) {
        return stubs[id]
    }
    return originalRequire.apply(this, arguments)
}

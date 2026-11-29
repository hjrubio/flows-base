'use strict'

// Compile the TypeScript server and component sources when the tests load them.
require('ts-node').register({
    transpileOnly: true,
    compilerOptions: {
        module: 'commonjs',
        esModuleInterop: true,
        experimentalDecorators: true,
        emitDecoratorMetadata: true,
        target: 'es2021',
        skipLibCheck: true
    }
})

const Module = require('module')
const path = require('path')
const originalResolve = Module._resolveFilename
const componentsEntry = path.resolve(__dirname, '../../../components/src/index.ts')

Module._resolveFilename = function (request, parent, isMain, options) {
    if (request === 'flowise-components') {
        return componentsEntry
    }
    return originalResolve.call(this, request, parent, isMain, options)
}

// App constructs a DataSource at import time. The native sqlite driver is not
// built in this environment, and that failure is not on the download path.
process.on('unhandledRejection', (err) => {
    const message = err && (err.message || String(err))
    if (typeof message === 'string' && message.includes('SQLite package has not been found')) {
        return
    }
    console.error(err)
    process.exit(1)
})

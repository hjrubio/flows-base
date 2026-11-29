'use strict'

const Module = require('module')
const path = require('path')

const stub = path.join(__dirname, 'apiChainSsrf.stubs.cjs')
const originalResolve = Module._resolveFilename

function isProductSupportModule(request) {
    if (typeof request !== 'string') return false
    const normalized = request.replace(/\\/g, '/')
    return /\/src\/(handler|utils|Interface)(\.ts)?$/.test(normalized)
}

function fromApiChain(parent) {
    const filename = parent && parent.filename ? parent.filename.replace(/\\/g, '/') : ''
    return filename.includes('/chains/ApiChain/')
}

Module._resolveFilename = function (request, parent, isMain, options) {
    if (fromApiChain(parent) && isProductSupportModule(request)) {
        return stub
    }
    return originalResolve.call(this, request, parent, isMain, options)
}

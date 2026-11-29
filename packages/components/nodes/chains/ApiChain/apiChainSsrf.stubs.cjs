'use strict'

// Logging and class-introspection helpers. The request path under test does not go through these.
class ConsoleCallbackHandler {
    constructor(logger) {
        this.logger = logger
    }
}

class CustomChainHandler {
    constructor() {}
}

async function additionalCallbacks() {
    return []
}

function getBaseClasses() {
    return []
}

module.exports = {
    ConsoleCallbackHandler,
    CustomChainHandler,
    additionalCallbacks,
    getBaseClasses
}

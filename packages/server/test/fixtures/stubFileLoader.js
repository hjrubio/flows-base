'use strict'

// Minimal stand-in for the file loader node. The storage write in
// createFileAttachment happens before this module's init() is called.
class StubFileLoader {
    async init() {
        throw new Error('stub file loader: storage write already happened')
    }
}

module.exports = { nodeClass: StubFileLoader }

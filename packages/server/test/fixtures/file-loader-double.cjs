class nodeClass {
    async init() {
        throw new Error('file loader init runs after the storage write')
    }
}

module.exports = { nodeClass }

// Leaf node loaded by buildFlow and initEndingNode through the real dynamic import.
// It records every init/run and echoes the question. It does not apply authorization.
const runs = []

class EchoChain {
    constructor() {
        this.label = 'Echo Chain'
        this.name = 'echoChain'
        this.category = 'Chains'
    }

    async init(_nodeData, input, options) {
        runs.push({
            phase: 'init',
            input,
            chatflowid: options && options.chatflowid
        })
        return { ready: true }
    }

    async run(_nodeData, input, options) {
        runs.push({
            phase: 'run',
            input,
            chatflowid: options && options.chatflowid
        })
        return 'prediction:' + input
    }
}

module.exports = { nodeClass: EchoChain, runs }

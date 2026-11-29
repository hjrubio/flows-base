/**
 * Stand-in for the workspace package so the public-chatflow tests can load the
 * server. The public read path does not call into this package. Any call fails
 * the test instead of pretending to implement component behavior.
 */
const calls = []

function called(name) {
    const fn = function stubbedFlowiseComponentsExport() {
        calls.push(name)
        throw new Error(`flowise-components.${name} was invoked while serving a public chatflow`)
    }
    fn.__flowiseComponentsStub = true
    return fn
}

const proxy = new Proxy(
    {},
    {
        get(_target, prop) {
            if (prop === '__esModule') return true
            if (prop === '__calls') return calls
            if (prop === 'then') return undefined
            if (typeof prop === 'symbol') return undefined
            return called(String(prop))
        }
    }
)

module.exports = proxy

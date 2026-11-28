/**
 * Load stand-in for the workspace package. The NVIDIA NIM request path does not
 * call into flowise-components; the server entrypoint imports it for unrelated routes.
 * Any actual call fails so a test cannot silently depend on this stand-in.
 */
const stub = new Proxy(
    {},
    {
        get(_target, prop) {
            if (prop === '__esModule') return true
            if (prop === 'then') return undefined
            if (prop === Symbol.toStringTag) return 'FlowiseComponentsStub'
            return function flowiseComponentsStub() {
                throw new Error('flowise-components stub was called: ' + String(prop))
            }
        }
    }
)

module.exports = stub

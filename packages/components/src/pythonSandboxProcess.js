'use strict'

// Entry point of the child process started by pythonSandbox.ts. It is launched with the Node.js permission
// model enabled, an empty environment and code generation from strings disabled; this file only adapts
// Pyodide to those restrictions and must never widen them.

const fs = require('fs')
const fsPromises = require('fs/promises')
const { syncBuiltinESMExports } = require('module')

const [mode, pyodidePath, packageCacheDir, packagesJson] = process.argv.slice(2)

// Emscripten's NODEFS reads open() flags from process.binding('constants'), which the permission model denies.
process.binding = (name) => {
    if (name === 'constants') return { fs: fs.constants }
    throw new Error(`process.binding('${name}') is not available`)
}

// Pyodide runs a recursive mkdir on the package cache before every package load, which needs write access
// even when the directory already exists.
const mkdir = fsPromises.mkdir
fsPromises.mkdir = async (dir, options) => {
    try {
        if ((await fsPromises.stat(dir)).isDirectory()) return undefined
    } catch (e) {
        // fall through to the real mkdir
    }
    return mkdir(dir, options)
}
syncBuiltinESMExports()

if (mode === 'execute') {
    // Pyodide keeps a reference to fetch for loading packages; packages are cached by the prepare step.
    globalThis.fetch = async () => {
        throw new Error('Network access is disabled')
    }
}

const errorMessage = (error) => String(error && error.message ? error.message : error)

const toResult = (value) => {
    if (value === undefined || value === null) return null
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return value
    const text = String(value)
    if (typeof value.destroy === 'function') value.destroy()
    return text
}

const main = async () => {
    const { loadPyodide } = require(pyodidePath)
    const pyodide = await loadPyodide({
        packageCacheDir,
        // Python code reaches JavaScript through the `js` module, which defaults to globalThis.
        jsglobals: { setTimeout, clearTimeout, setInterval, clearInterval },
        stdout: () => {},
        stderr: () => {}
    })
    const loadErrors = []
    await pyodide.loadPackage(JSON.parse(packagesJson), {
        messageCallback: () => {},
        errorCallback: (message) => loadErrors.push(message)
    })
    if (loadErrors.length) throw new Error(loadErrors.join('\n'))

    if (mode === 'prepare') {
        process.send({ type: 'ready' }, () => process.exit(0))
        return
    }

    process.on('message', async (message) => {
        const { id, code } = message || {}
        try {
            const result = await pyodide.runPythonAsync(String(code))
            process.send({ id, result: toResult(result) })
        } catch (error) {
            process.send({ id, error: errorMessage(error) })
        }
    })
    process.send({ type: 'ready' })
}

main().catch((error) => {
    process.send({ type: 'ready', error: errorMessage(error) }, () => process.exit(1))
})

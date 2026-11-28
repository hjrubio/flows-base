import { ChildProcess, fork } from 'child_process'
import * as fs from 'fs'
import * as path from 'path'
import { getUserHome } from './utils'

const STARTUP_TIMEOUT_MS = 120000
const EXECUTION_TIMEOUT_MS = 120000
const STDERR_LIMIT = 4096

type SandboxMode = 'prepare' | 'execute'

interface SandboxMessage {
    type?: string
    id?: number
    result?: any
    error?: string
}

const preparedPackages = new Map<string, Promise<void>>()

const getPermissionFlag = (): string => {
    if (process.allowedNodeEnvironmentFlags.has('--permission')) return '--permission'
    if (process.allowedNodeEnvironmentFlags.has('--experimental-permission')) return '--experimental-permission'
    throw new Error('Running Python code requires Node.js 20 or later, which provides the permission model used to sandbox it')
}

const getPackageCacheDir = (): string => {
    const dir = path.join(getUserHome(), '.flowise', 'pyodideCacheDir')
    fs.mkdirSync(dir, { recursive: true })
    return fs.realpathSync(dir)
}

const spawnSandbox = (mode: SandboxMode, packages: string[]): ChildProcess => {
    const script = fs.realpathSync(path.join(__dirname, 'pythonSandboxProcess.js'))
    const pyodideEntry = fs.realpathSync(require.resolve('pyodide'))
    const pyodideDir = path.dirname(pyodideEntry)
    const cacheDir = getPackageCacheDir()

    const execArgv = [
        getPermissionFlag(),
        `--allow-fs-read=${script}`,
        `--allow-fs-read=${pyodideDir}`,
        `--allow-fs-read=${cacheDir}`,
        '--disallow-code-generation-from-strings'
    ]
    // Only the prepare step, which runs no user or model supplied code, may populate the package cache.
    if (mode === 'prepare') execArgv.push(`--allow-fs-write=${cacheDir}`)

    return fork(script, [mode, pyodideEntry, cacheDir, JSON.stringify(packages)], {
        execPath: process.execPath,
        execArgv,
        env: {},
        cwd: cacheDir,
        stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
        serialization: 'json'
    })
}

const collectStderr = (child: ChildProcess): (() => string) => {
    let stderr = ''
    child.stderr?.on('data', (chunk: Buffer) => {
        stderr = (stderr + chunk.toString()).slice(-STDERR_LIMIT)
    })
    return () => stderr.trim()
}

const waitForReady = (child: ChildProcess, getStderr: () => string): Promise<void> => {
    return new Promise((resolve, reject) => {
        const fail = (message: string) => {
            cleanup()
            child.kill('SIGKILL')
            const stderr = getStderr()
            reject(new Error(stderr ? `${message}\n${stderr}` : message))
        }
        const onMessage = (message: SandboxMessage) => {
            if (message?.type !== 'ready') return
            if (message.error) return fail(`Python sandbox failed to start: ${message.error}`)
            cleanup()
            resolve()
        }
        const onExit = (code: number | null, signal: string | null) => fail(`Python sandbox exited during startup (${signal ?? code})`)
        const onError = (error: Error) => fail(`Python sandbox failed to start: ${error.message}`)
        const timer = setTimeout(() => fail('Python sandbox timed out during startup'), STARTUP_TIMEOUT_MS)
        const cleanup = () => {
            clearTimeout(timer)
            child.off('message', onMessage)
            child.off('exit', onExit)
            child.off('error', onError)
        }
        child.on('message', onMessage)
        child.on('exit', onExit)
        child.on('error', onError)
    })
}

const preparePackages = (packages: string[]): Promise<void> => {
    const key = JSON.stringify(packages)
    let prepared = preparedPackages.get(key)
    if (!prepared) {
        const child = spawnSandbox('prepare', packages)
        prepared = waitForReady(child, collectStderr(child)).catch((error) => {
            preparedPackages.delete(key)
            throw error
        })
        preparedPackages.set(key, prepared)
    }
    return prepared
}

/**
 * Runs untrusted Python (such as LLM generated code) with Pyodide in a separate Node.js process that has no
 * environment variables, cannot spawn processes, cannot write files, can only read the Pyodide distribution
 * and its package cache, and cannot reach JavaScript globals or the network from Python.
 */
export class PythonSandbox {
    private child: ChildProcess
    private getStderr: () => string
    private nextId = 0
    private pending = new Map<number, { resolve: (value: any) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }>()
    private exited = false

    private constructor(child: ChildProcess) {
        this.child = child
        this.getStderr = collectStderr(child)
        child.on('message', (message: SandboxMessage) => this.onMessage(message))
        child.on('exit', (code, signal) => {
            this.exited = true
            this.rejectAll(`Python sandbox exited (${signal ?? code})`)
        })
        child.on('error', (error) => this.rejectAll(`Python sandbox error: ${error.message}`))
    }

    static async create(packages: string[] = []): Promise<PythonSandbox> {
        await preparePackages(packages)
        const child = spawnSandbox('execute', packages)
        const sandbox = new PythonSandbox(child)
        try {
            await waitForReady(child, sandbox.getStderr)
        } catch (error) {
            sandbox.dispose()
            throw error
        }
        return sandbox
    }

    run(code: string, timeoutMs: number = EXECUTION_TIMEOUT_MS): Promise<any> {
        if (this.exited || !this.child.connected) return Promise.reject(new Error('Python sandbox is not running'))
        const id = this.nextId++
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                this.pending.delete(id)
                reject(new Error('Python code execution timed out'))
                this.dispose()
            }, timeoutMs)
            this.pending.set(id, { resolve, reject, timer })
            this.child.send({ id, code })
        })
    }

    dispose(): void {
        if (!this.exited) this.child.kill('SIGKILL')
    }

    private onMessage(message: SandboxMessage) {
        if (typeof message?.id !== 'number') return
        const entry = this.pending.get(message.id)
        if (!entry) return
        this.pending.delete(message.id)
        clearTimeout(entry.timer)
        if (typeof message.error === 'string') {
            entry.reject(new Error(message.error))
        } else {
            const result = message.result
            entry.resolve(result === null || ['string', 'number', 'boolean'].includes(typeof result) ? result : String(result))
        }
    }

    private rejectAll(reason: string) {
        const stderr = this.getStderr()
        for (const [id, entry] of this.pending) {
            clearTimeout(entry.timer)
            entry.reject(new Error(stderr ? `${reason}\n${stderr}` : reason))
            this.pending.delete(id)
        }
    }
}

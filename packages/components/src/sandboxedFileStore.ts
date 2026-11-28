import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Serializable } from '@langchain/core/load/serializable'

const { O_RDONLY, O_WRONLY, O_CREAT } = fs.constants
const O_NOFOLLOW = fs.constants.O_NOFOLLOW ?? 0
const O_NONBLOCK = fs.constants.O_NONBLOCK ?? 0
const O_DIRECTORY = fs.constants.O_DIRECTORY ?? 0

const PROC_SELF_FD = '/proc/self/fd'
const hasProcFd = process.platform === 'linux' && fs.existsSync(PROC_SELF_FD)

const isWithin = (base: string, target: string, allowEqual: boolean): boolean => {
    const relative = path.relative(base, target)
    if (relative === '') return allowEqual
    return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)
}

const invalidPath = (filePath: string) =>
    new Error(`Invalid file path "${filePath}": path must be relative and stay inside the base directory`)

/**
 * File store that confines every read and write to a single base directory.
 * Paths are relative to the base directory; absolute paths, parent segments that
 * leave it, symlinked target files and symlinked directories that point outside it
 * are rejected. The file is opened once and all checks are made against that open
 * handle, so the object that is read or written is the one that was validated.
 */
export class SandboxedFileStore extends Serializable {
    lc_namespace = ['flowise', 'stores', 'file', 'sandboxed']

    basePath: string

    constructor(basePath?: string) {
        super()
        this.basePath = basePath ? path.resolve(basePath) : fs.mkdtempSync(path.join(os.tmpdir(), 'flowise-file-tool-'))
    }

    async readFile(filePath: string): Promise<string> {
        const handle = await this.openInside(filePath, O_RDONLY | O_NONBLOCK)
        try {
            return await handle.readFile('utf8')
        } finally {
            await handle.close()
        }
    }

    async writeFile(filePath: string, contents: string): Promise<void> {
        // No O_TRUNC: an existing file is only truncated after the open handle has been validated
        const handle = await this.openInside(filePath, O_WRONLY | O_CREAT | O_NONBLOCK)
        try {
            await handle.truncate(0)
            await handle.writeFile(contents, 'utf8')
        } finally {
            await handle.close()
        }
    }

    private async openInside(filePath: string, flags: number): Promise<fs.promises.FileHandle> {
        if (typeof filePath !== 'string' || !filePath || filePath.includes('\0')) throw invalidPath(String(filePath))
        if (path.isAbsolute(filePath) || path.win32.isAbsolute(filePath)) throw invalidPath(filePath)

        const realBase = await fs.promises.realpath(this.basePath)
        const target = path.resolve(realBase, filePath)
        if (!isWithin(realBase, target, false)) throw invalidPath(filePath)

        const name = path.basename(target)
        const handle = hasProcFd
            ? await this.openViaDirHandle(realBase, path.dirname(target), name, flags, filePath)
            : await this.openViaRealPath(realBase, path.dirname(target), name, flags, filePath)

        try {
            const stat = await handle.stat()
            if (!stat.isFile()) throw invalidPath(filePath)
        } catch (error) {
            await handle.close()
            throw error
        }
        return handle
    }

    /**
     * Opens the parent directory once, verifies where that directory handle really
     * is, then opens the file relative to the same handle through /proc/self/fd so
     * the directory cannot be swapped between the check and the open.
     */
    private async openViaDirHandle(
        realBase: string,
        parent: string,
        name: string,
        flags: number,
        filePath: string
    ): Promise<fs.promises.FileHandle> {
        const dir = await fs.promises.open(parent, O_RDONLY | O_DIRECTORY)
        try {
            const realDir = await fs.promises.readlink(path.join(PROC_SELF_FD, String(dir.fd)))
            if (!isWithin(realBase, realDir, true)) throw invalidPath(filePath)
            return await fs.promises.open(path.join(PROC_SELF_FD, String(dir.fd), name), flags | O_NOFOLLOW, 0o666)
        } catch (error) {
            if (error?.code === 'ELOOP') throw invalidPath(filePath)
            throw error
        } finally {
            await dir.close()
        }
    }

    /**
     * Fallback for platforms without /proc/self/fd: opens the file through its
     * canonical, symlink-free path and confirms the opened handle is the file at
     * that path before it is used.
     */
    private async openViaRealPath(
        realBase: string,
        parent: string,
        name: string,
        flags: number,
        filePath: string
    ): Promise<fs.promises.FileHandle> {
        const realDir = await fs.promises.realpath(parent)
        if (!isWithin(realBase, realDir, true)) throw invalidPath(filePath)
        const canonical = path.join(realDir, name)

        let handle: fs.promises.FileHandle
        try {
            handle = await fs.promises.open(canonical, flags | O_NOFOLLOW, 0o666)
        } catch (error) {
            if (error?.code === 'ELOOP') throw invalidPath(filePath)
            throw error
        }
        try {
            const [opened, atPath] = await Promise.all([handle.stat({ bigint: true }), fs.promises.lstat(canonical, { bigint: true })])
            if (atPath.isSymbolicLink() || opened.dev !== atPath.dev || opened.ino !== atPath.ino) throw invalidPath(filePath)
            if ((await fs.promises.realpath(realDir)) !== realDir) throw invalidPath(filePath)
        } catch (error) {
            await handle.close()
            throw error
        }
        return handle
    }
}

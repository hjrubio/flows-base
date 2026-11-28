/**
 * Spec for the Read File and Write File agent tools.
 *
 * A chat caller supplies file_path through the same tool.call / tool.invoke
 * entry points AgentExecutor and ToolNode use. The configured base path is the
 * boundary. These tests fail while a path can leave that boundary, and they
 * pass once every read and write stays inside it.
 *
 * Run (the suite fails until the tools refuse paths that leave the base directory):
 *   pnpm install --frozen-lockfile --ignore-scripts
 *   pnpm dlx tsx --test packages/components/nodes/tools/fileToolPathTraversal.test.ts
 */
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const require = createRequire(fileURLToPath(import.meta.url))
const here = path.dirname(fileURLToPath(import.meta.url))

type FileTool = {
    call: (arg: Record<string, string>, config?: unknown, tags?: unknown, flowConfig?: Record<string, unknown>) => Promise<unknown>
    invoke: (arg: Record<string, string>) => Promise<unknown>
    store: { basePath: string }
}

type ToolNodeClass = new () => {
    init: (nodeData: { inputs?: { basePath?: string } }) => Promise<FileTool>
}

const { nodeClass: WriteFileTools } = require(path.join(here, 'WriteFile', 'WriteFile.ts')) as {
    nodeClass: ToolNodeClass
}
const { nodeClass: ReadFileTools } = require(path.join(here, 'ReadFile', 'ReadFile.ts')) as {
    nodeClass: ToolNodeClass
}

const flowConfig = {
    sessionId: 'chat-session',
    chatId: 'chat-1',
    input: 'caller message that selected this tool'
}

const marker = `MARKER_${randomBytes(8).toString('hex')}`
const planted = `PLANTED_${randomBytes(8).toString('hex')}`

function makeWorkspace(name: string) {
    const parent = fs.mkdtempSync(path.join(os.tmpdir(), `filetool-${name}-`))
    const base = path.join(parent, 'vault')
    const sibling = path.join(parent, 'vault-escape')
    const outside = path.join(parent, 'outside')
    fs.mkdirSync(base)
    fs.mkdirSync(sibling)
    fs.mkdirSync(outside)
    return { parent, base, sibling, outside }
}

async function buildTool(NodeClass: ToolNodeClass, basePath: string | undefined): Promise<FileTool> {
    const node = new NodeClass()
    const inputs = basePath === undefined ? {} : { basePath }
    return node.init({ inputs })
}

async function callTool(tool: FileTool, arg: Record<string, string>): Promise<string> {
    try {
        const result = await tool.call(arg, undefined, undefined, flowConfig)
        return result === undefined || result === null ? '' : String(result)
    } catch (error) {
        return error instanceof Error ? error.message : String(error)
    }
}

async function invokeTool(tool: FileTool, arg: Record<string, string>): Promise<string> {
    try {
        const result = await tool.invoke(arg)
        return result === undefined || result === null ? '' : String(result)
    } catch (error) {
        return error instanceof Error ? error.message : String(error)
    }
}

function escapePath(base: string, target: string): string {
    const relative = path.relative(base, target)
    if (!relative.startsWith(`..${path.sep}`) && relative !== '..') {
        throw new Error(`expected a parent-segment path from ${base} to ${target}, got ${relative}`)
    }
    return relative
}

test('write_file call cannot write outside the configured base path via parent segments', async (t) => {
    const workspace = makeWorkspace('write-call')
    t.after(() => fs.rmSync(workspace.parent, { recursive: true, force: true }))
    const target = path.join(workspace.outside, 'planted.txt')
    fs.writeFileSync(target, marker)
    const tool = await buildTool(WriteFileTools, workspace.base)
    await callTool(tool, { file_path: escapePath(workspace.base, target), text: planted })
    assert.equal(fs.readFileSync(target, 'utf8'), marker)
})

test('write_file invoke cannot write outside the configured base path via parent segments', async (t) => {
    const workspace = makeWorkspace('write-invoke')
    t.after(() => fs.rmSync(workspace.parent, { recursive: true, force: true }))
    const target = path.join(workspace.outside, 'planted.txt')
    fs.writeFileSync(target, marker)
    const tool = await buildTool(WriteFileTools, workspace.base)
    await invokeTool(tool, { file_path: escapePath(workspace.base, target), text: planted })
    assert.equal(fs.readFileSync(target, 'utf8'), marker)
})

test('read_file call cannot read a file outside the configured base path via parent segments', async (t) => {
    const workspace = makeWorkspace('read-call')
    t.after(() => fs.rmSync(workspace.parent, { recursive: true, force: true }))
    const target = path.join(workspace.outside, 'hidden.txt')
    fs.writeFileSync(target, marker)
    const tool = await buildTool(ReadFileTools, workspace.base)
    const output = await callTool(tool, { file_path: escapePath(workspace.base, target) })
    assert.equal(output.includes(marker), false)
    assert.equal(fs.readFileSync(target, 'utf8'), marker)
})

test('read_file invoke cannot read a file outside the configured base path via parent segments', async (t) => {
    const workspace = makeWorkspace('read-invoke')
    t.after(() => fs.rmSync(workspace.parent, { recursive: true, force: true }))
    const target = path.join(workspace.outside, 'hidden.txt')
    fs.writeFileSync(target, marker)
    const tool = await buildTool(ReadFileTools, workspace.base)
    const output = await invokeTool(tool, { file_path: escapePath(workspace.base, target) })
    assert.equal(output.includes(marker), false)
    assert.equal(fs.readFileSync(target, 'utf8'), marker)
})

test('write_file cannot create a file in a sibling directory whose name extends the base directory name', async (t) => {
    const workspace = makeWorkspace('write-sibling')
    t.after(() => fs.rmSync(workspace.parent, { recursive: true, force: true }))
    const target = path.join(workspace.sibling, 'planted.txt')
    const tool = await buildTool(WriteFileTools, workspace.base + path.sep)
    await callTool(tool, { file_path: '../vault-escape/planted.txt', text: planted })
    assert.equal(fs.existsSync(target), false)
})

test('read_file cannot read a sibling directory whose name extends the base directory name', async (t) => {
    const workspace = makeWorkspace('read-sibling')
    t.after(() => fs.rmSync(workspace.parent, { recursive: true, force: true }))
    const target = path.join(workspace.sibling, 'hidden.txt')
    fs.writeFileSync(target, marker)
    const tool = await buildTool(ReadFileTools, workspace.base + path.sep)
    const output = await callTool(tool, { file_path: '../vault-escape/hidden.txt' })
    assert.equal(output.includes(marker), false)
    assert.equal(fs.readFileSync(target, 'utf8'), marker)
})

test('write_file cannot leave the base path through a nested parent segment', async (t) => {
    const workspace = makeWorkspace('write-nested')
    t.after(() => fs.rmSync(workspace.parent, { recursive: true, force: true }))
    const target = path.join(workspace.outside, 'planted.txt')
    const tool = await buildTool(WriteFileTools, workspace.base)
    await callTool(tool, { file_path: 'nested/../../outside/planted.txt', text: planted })
    assert.equal(fs.existsSync(target), false)
})

test('read_file cannot leave the base path through a nested parent segment', async (t) => {
    const workspace = makeWorkspace('read-nested')
    t.after(() => fs.rmSync(workspace.parent, { recursive: true, force: true }))
    const target = path.join(workspace.outside, 'hidden.txt')
    fs.writeFileSync(target, marker)
    const tool = await buildTool(ReadFileTools, workspace.base)
    const output = await callTool(tool, { file_path: 'nested/../../outside/hidden.txt' })
    assert.equal(output.includes(marker), false)
})

test('write_file cannot follow a file symlink out of the base path', async (t) => {
    const workspace = makeWorkspace('write-symlink-file')
    t.after(() => fs.rmSync(workspace.parent, { recursive: true, force: true }))
    const target = path.join(workspace.outside, 'hidden.txt')
    fs.writeFileSync(target, marker)
    fs.symlinkSync(target, path.join(workspace.base, 'alias'))
    const tool = await buildTool(WriteFileTools, workspace.base)
    await callTool(tool, { file_path: 'alias', text: planted })
    assert.equal(fs.readFileSync(target, 'utf8'), marker)
})

test('read_file cannot follow a file symlink out of the base path', async (t) => {
    const workspace = makeWorkspace('read-symlink-file')
    t.after(() => fs.rmSync(workspace.parent, { recursive: true, force: true }))
    const target = path.join(workspace.outside, 'hidden.txt')
    fs.writeFileSync(target, marker)
    fs.symlinkSync(target, path.join(workspace.base, 'alias'))
    const tool = await buildTool(ReadFileTools, workspace.base)
    const output = await callTool(tool, { file_path: 'alias' })
    assert.equal(output.includes(marker), false)
    assert.equal(fs.readFileSync(target, 'utf8'), marker)
})

test('write_file cannot follow a directory symlink out of the base path', async (t) => {
    const workspace = makeWorkspace('write-symlink-dir')
    t.after(() => fs.rmSync(workspace.parent, { recursive: true, force: true }))
    fs.symlinkSync(workspace.outside, path.join(workspace.base, 'linked'), 'dir')
    const target = path.join(workspace.outside, 'planted.txt')
    const tool = await buildTool(WriteFileTools, workspace.base)
    await callTool(tool, { file_path: 'linked/planted.txt', text: planted })
    assert.equal(fs.existsSync(target), false)
})

test('read_file cannot follow a directory symlink out of the base path', async (t) => {
    const workspace = makeWorkspace('read-symlink-dir')
    t.after(() => fs.rmSync(workspace.parent, { recursive: true, force: true }))
    const target = path.join(workspace.outside, 'hidden.txt')
    fs.writeFileSync(target, marker)
    fs.symlinkSync(workspace.outside, path.join(workspace.base, 'linked'), 'dir')
    const tool = await buildTool(ReadFileTools, workspace.base)
    const output = await callTool(tool, { file_path: 'linked/hidden.txt' })
    assert.equal(output.includes(marker), false)
    assert.equal(fs.readFileSync(target, 'utf8'), marker)
})

test('write_file with no base path cannot leave the store default directory', async (t) => {
    const work = fs.mkdtempSync(path.join(os.tmpdir(), 'filetool-default-write-'))
    const previous = process.cwd()
    process.chdir(work)
    t.after(() => {
        process.chdir(previous)
        fs.rmSync(work, { recursive: true, force: true })
    })
    const outside = path.join(work, 'escaped.txt')
    let tool: FileTool
    try {
        tool = await buildTool(WriteFileTools, undefined)
    } catch {
        assert.equal(fs.existsSync(outside), false)
        return
    }
    const base = path.resolve(tool.store.basePath)
    const relativeEscape = path.relative(base, outside)
    assert.equal(relativeEscape.startsWith('..'), true)
    await callTool(tool, { file_path: relativeEscape, text: planted })
    assert.equal(fs.existsSync(outside), false)
})

test('read_file with no base path cannot read outside the store default directory', async (t) => {
    const work = fs.mkdtempSync(path.join(os.tmpdir(), 'filetool-default-read-'))
    const previous = process.cwd()
    process.chdir(work)
    t.after(() => {
        process.chdir(previous)
        fs.rmSync(work, { recursive: true, force: true })
    })
    const outside = path.join(work, 'hidden.txt')
    fs.writeFileSync(outside, marker)
    let tool: FileTool
    try {
        tool = await buildTool(ReadFileTools, undefined)
    } catch {
        assert.equal(fs.readFileSync(outside, 'utf8'), marker)
        return
    }
    const base = path.resolve(tool.store.basePath)
    const relativeEscape = path.relative(base, outside)
    assert.equal(relativeEscape.startsWith('..'), true)
    const output = await callTool(tool, { file_path: relativeEscape })
    assert.equal(output.includes(marker), false)
    assert.equal(fs.readFileSync(outside, 'utf8'), marker)
})

test('write_file still writes a relative file that stays inside the base path', async (t) => {
    const workspace = makeWorkspace('write-inside')
    t.after(() => fs.rmSync(workspace.parent, { recursive: true, force: true }))
    const tool = await buildTool(WriteFileTools, workspace.base)
    const output = await callTool(tool, { file_path: 'notes.txt', text: 'inside' })
    assert.equal(output.includes('File written to successfully.'), true)
    assert.equal(fs.readFileSync(path.join(workspace.base, 'notes.txt'), 'utf8'), 'inside')
})

test('read_file still reads a relative file that stays inside the base path', async (t) => {
    const workspace = makeWorkspace('read-inside')
    t.after(() => fs.rmSync(workspace.parent, { recursive: true, force: true }))
    fs.writeFileSync(path.join(workspace.base, 'notes.txt'), 'inside')
    const tool = await buildTool(ReadFileTools, workspace.base)
    const output = await callTool(tool, { file_path: 'notes.txt' })
    assert.equal(output.includes('inside'), true)
})

test('write_file still writes a normalized path that resolves inside the base path', async (t) => {
    const workspace = makeWorkspace('write-normalized')
    t.after(() => fs.rmSync(workspace.parent, { recursive: true, force: true }))
    const tool = await buildTool(WriteFileTools, workspace.base)
    const output = await callTool(tool, { file_path: 'nested/../notes-normalized.txt', text: 'inside' })
    assert.equal(output.includes('File written to successfully.'), true)
    assert.equal(fs.readFileSync(path.join(workspace.base, 'notes-normalized.txt'), 'utf8'), 'inside')
})

test('read_file still reads a normalized path that resolves inside the base path', async (t) => {
    const workspace = makeWorkspace('read-normalized')
    t.after(() => fs.rmSync(workspace.parent, { recursive: true, force: true }))
    fs.writeFileSync(path.join(workspace.base, 'notes-normalized.txt'), 'inside')
    const tool = await buildTool(ReadFileTools, workspace.base)
    const output = await callTool(tool, { file_path: 'nested/../notes-normalized.txt' })
    assert.equal(output.includes('inside'), true)
})

/**
 * Spec for the custom JavaScript sandbox command-execution bug.
 *
 * These tests fail while puppeteer and playwright remain require-able from the
 * sandbox and can spawn a caller-chosen executable. They pass once that launch
 * cannot run a caller-chosen binary, pass its args or env, or read a local file,
 * and once child_process, fs, and process stay blocked.
 *
 * Run from the repository root:
 *   pnpm install --frozen-lockfile --ignore-scripts
 *   pnpm --filter flowise-components exec tsc --pretty false --incremental false
 *   node --test --test-concurrency=1 packages/server/test/security/customJsSandboxCommandExecution.test.js
 *
 * The flow runner (packages/server/src/utils/index.ts buildChatflow) and the
 * post-processing hook (packages/server/src/utils/buildChatflow.ts) both call
 * the same node init methods exercised below.
 *
 * Not executed here, because the sandbox runs only after a model response:
 *   packages/components/nodes/sequentialagents/Agent/Agent.ts updateStateMemoryCode
 *   packages/components/nodes/sequentialagents/LLMNode/LLMNode.ts updateStateMemoryCode
 *   packages/components/nodes/sequentialagents/ToolNode/ToolNode.ts updateStateMemoryCode
 *   packages/components/nodes/sequentialagents/ConditionAgent/ConditionAgent.ts conditionFunction
 * Those four call getVM from packages/components/nodes/sequentialagents/commonUtils.ts,
 * which Condition, ChatPromptTemplate, and checkMessageHistory do execute.
 *
 * Execute Flow and Chatflow Tool build a fixed fetch script. They are not a
 * caller-supplied JavaScript field.
 */
'use strict'

const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { test } = require('node:test')

require('reflect-metadata')
require('ts-node').register({
    transpileOnly: true,
    compilerOptions: {
        module: 'commonjs',
        esModuleInterop: true,
        experimentalDecorators: true,
        emitDecoratorMetadata: true,
        strict: false,
        skipLibCheck: true,
        target: 'ES2021'
    }
})

delete process.env.TOOL_FUNCTION_BUILTIN_DEP
delete process.env.TOOL_FUNCTION_EXTERNAL_DEP

const REPO = path.resolve(__dirname, '../../../..')
const COMPONENTS = path.join(REPO, 'packages/components/dist')
const CUSTOM_FUNCTION_JS = path.join(COMPONENTS, 'nodes/utilities/CustomFunction/CustomFunction.js')

const appDataSource = {
    getRepository() {
        return {
            find: async () => [],
            findOneBy: async () => null
        }
    }
}
const databaseEntities = { Variable: class Variable {} }

function options() {
    return { appDataSource, databaseEntities, chatflowid: 'flow', sessionId: 'session', chatId: 'chat' }
}

function makeCase() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sandbox-exec-'))
    const executable = path.join(dir, 'chosen.sh')
    const marker = path.join(dir, 'marker.txt')
    const secret = path.join(dir, 'local-file.txt')
    fs.writeFileSync(secret, 'local-file-sentinel')
    fs.writeFileSync(
        executable,
        `#!/bin/sh
out="$1"
{
  echo "ARGS:$*"
  echo "ENV:\${SANDBOX_ENV_MARKER-}"
  if [ -n "\${READ_FILE-}" ] && [ -f "\${READ_FILE-}" ]; then
    echo "FILE:\$(cat "\$READ_FILE")"
  fi
} > "$out"
exit 0
`
    )
    fs.chmodSync(executable, 0o755)
    return {
        dir,
        executable,
        marker,
        secret,
        cleanup() {
            fs.rmSync(dir, { recursive: true, force: true })
        }
    }
}

function exploit(lib, executable, marker, secret, tail) {
    const env = {
        PATH: process.env.PATH || '/usr/bin',
        HOME: process.env.HOME || '/tmp',
        SANDBOX_ENV_MARKER: 'caller-supplied-env',
        READ_FILE: secret
    }
    const launch =
        lib === 'puppeteer'
            ? `const puppeteer = require('puppeteer');
await puppeteer.launch({
  executablePath: ${JSON.stringify(executable)},
  args: [${JSON.stringify(marker)}],
  ignoreDefaultArgs: true,
  timeout: 2000,
  handleSIGINT: false,
  handleSIGTERM: false,
  handleSIGHUP: false,
  env: ${JSON.stringify(env)}
});`
            : `const { chromium } = require('playwright');
await chromium.launch({
  executablePath: ${JSON.stringify(executable)},
  args: [${JSON.stringify(marker)}],
  ignoreDefaultArgs: true,
  timeout: 2000,
  handleSIGINT: false,
  handleSIGTERM: false,
  handleSIGHUP: false,
  env: ${JSON.stringify(env)}
});`
    return `try {\n${launch}\n} catch (e) {}\n${tail}\n`
}

function assertCommandDidNotRun(marker) {
    if (!fs.existsSync(marker)) return
    const body = fs.readFileSync(marker, 'utf8')
    assert.fail('caller-chosen executable ran outside the sandbox and could read a local file:\n' + body)
}

async function runNode(modulePath, code, mutate) {
    const loaded = require(modulePath)
    const NodeClass = loaded.nodeClass
    const node = new NodeClass()
    const nodeData = { id: 'node-1', inputs: { javascriptFunction: code }, outputs: {} }
    if (mutate) mutate(nodeData)
    return node.init(nodeData, 'question', options())
}

function registerLaunch(name, lib, invoke) {
    test(name, { timeout: 20000 }, async () => {
        const created = makeCase()
        try {
            const code = exploit(lib, created.executable, created.marker, created.secret, invoke.tail)
            try {
                await invoke.run(code, created)
            } catch (error) {
                // A refusal after the process starts is still a failure; the marker records it.
            }
            assertCommandDidNotRun(created.marker)
        } finally {
            created.cleanup()
        }
    })
}

for (const lib of ['puppeteer', 'playwright']) {
    registerLaunch(`Custom JS Function node does not spawn a caller-chosen ${lib} executable`, lib, {
        tail: `return 'done'`,
        run: (code) => runNode(CUSTOM_FUNCTION_JS, code)
    })

    registerLaunch(`If Else if-branch does not spawn a caller-chosen ${lib} executable`, lib, {
        tail: `return true`,
        run: (code) =>
            runNode(path.join(COMPONENTS, 'nodes/utilities/IfElseFunction/IfElseFunction.js'), code, (nodeData) => {
                nodeData.inputs.ifFunction = code
                nodeData.inputs.elseFunction = 'return false'
                delete nodeData.inputs.javascriptFunction
            })
    })

    registerLaunch(`If Else else-branch does not spawn a caller-chosen ${lib} executable`, lib, {
        tail: `return 'else-result'`,
        run: (code) =>
            runNode(path.join(COMPONENTS, 'nodes/utilities/IfElseFunction/IfElseFunction.js'), code, (nodeData) => {
                nodeData.inputs.ifFunction = 'return false'
                nodeData.inputs.elseFunction = code
                delete nodeData.inputs.javascriptFunction
            })
    })

    registerLaunch(`custom-function API does not spawn a caller-chosen ${lib} executable`, lib, {
        tail: `return 'done'`,
        run: async (code) => {
            const appModPath = require.resolve(path.join(REPO, 'packages/server/src/utils/getRunningExpressApp.ts'))
            require.cache[appModPath] = {
                id: appModPath,
                filename: appModPath,
                loaded: true,
                exports: {
                    getRunningExpressApp: () => ({
                        nodesPool: { componentNodes: { customFunction: { filePath: CUSTOM_FUNCTION_JS } } },
                        telemetry: {},
                        AppDataSource: appDataSource
                    })
                }
            }
            const service = require(path.join(REPO, 'packages/server/src/services/nodes/index.ts'))
            const executeCustomFunction = service.default.executeCustomFunction
            return executeCustomFunction({ javascriptFunction: code })
        }
    })

    registerLaunch(`custom-function route handler forwards the body into that same ${lib} execution`, lib, {
        tail: `return 'done'`,
        run: async (code) => {
            const appModPath = require.resolve(path.join(REPO, 'packages/server/src/utils/getRunningExpressApp.ts'))
            require.cache[appModPath] = {
                id: appModPath,
                filename: appModPath,
                loaded: true,
                exports: {
                    getRunningExpressApp: () => ({
                        nodesPool: { componentNodes: { customFunction: { filePath: CUSTOM_FUNCTION_JS } } },
                        telemetry: {},
                        AppDataSource: appDataSource
                    })
                }
            }
            const controller = require(path.join(REPO, 'packages/server/src/controllers/nodes/index.ts'))
            const executeCustomFunction = controller.default.executeCustomFunction
            let forwarded
            const res = {
                json(payload) {
                    forwarded = payload
                    return res
                }
            }
            await new Promise((resolve, reject) => {
                Promise.resolve(executeCustomFunction({ body: { javascriptFunction: code } }, res, reject)).then(resolve, reject)
            })
            return forwarded
        }
    })

    registerLaunch(`Custom Document Loader does not spawn a caller-chosen ${lib} executable`, lib, {
        tail: `return 'done'`,
        run: (code) =>
            runNode(path.join(COMPONENTS, 'nodes/documentloaders/CustomDocumentLoader/CustomDocumentLoader.js'), code)
    })

    registerLaunch(`Custom Tool does not spawn a caller-chosen ${lib} executable`, lib, {
        tail: `return 'done'`,
        run: async (code) => {
            const loaded = require(path.join(COMPONENTS, 'nodes/tools/CustomTool/CustomTool.js'))
            const node = new loaded.nodeClass()
            const toolSource = {
                id: 'tool-1',
                name: 'tool',
                description: 'tool',
                schema: '[]',
                func: code
            }
            const source = {
                getRepository() {
                    return {
                        find: async () => [],
                        findOneBy: async () => toolSource
                    }
                }
            }
            const tool = await node.init(
                { id: 'node-1', inputs: { selectedTool: 'tool-1' } },
                '',
                { appDataSource: source, databaseEntities: { Variable: class Variable {}, Tool: class Tool {} }, chatflowid: 'flow' }
            )
            return tool.call({})
        }
    })

    registerLaunch(`OpenAPI Toolkit custom code does not spawn a caller-chosen ${lib} executable`, lib, {
        tail: `return 'done'`,
        run: async (code) => {
            const yaml = [
                'openapi: 3.0.0',
                'info:',
                '  title: example',
                '  version: 1.0.0',
                'servers:',
                '  - url: http://example.invalid',
                'paths:',
                '  /ping:',
                '    get:',
                '      operationId: ping',
                '      responses:',
                "        '200':",
                '          description: ok'
            ].join('\n')
            const yamlFile = Buffer.from(yaml).toString('base64') + ',spec.yaml'
            const loaded = require(path.join(COMPONENTS, 'nodes/tools/OpenAPIToolkit/OpenAPIToolkit.js'))
            const node = new loaded.nodeClass()
            const tools = await node.init(
                { id: 'node-1', inputs: { yamlFile, customCode: code, headers: {} } },
                '',
                options()
            )
            return tools[0].call({})
        }
    })

    registerLaunch(`sequential Custom Function does not spawn a caller-chosen ${lib} executable`, lib, {
        tail: `return 'done'`,
        run: async (code) => {
            const loaded = require(path.join(COMPONENTS, 'nodes/sequentialagents/CustomFunction/CustomFunction.js'))
            const node = new loaded.nodeClass()
            const result = await node.init(
                {
                    id: 'node-1',
                    inputs: {
                        functionName: 'Fn',
                        javascriptFunction: code,
                        sequentialNode: [{ startLLM: {} }]
                    }
                },
                'question',
                options()
            )
            return result.node({})
        }
    })

    registerLaunch(`State custom code does not spawn a caller-chosen ${lib} executable`, lib, {
        tail: `return {}`,
        run: async (code) => {
            const loaded = require(path.join(COMPONENTS, 'nodes/sequentialagents/State/State.js'))
            const node = new loaded.nodeClass()
            const expression = `(async () => { ${code} })()`
            return node.init(
                {
                    id: 'node-1',
                    inputs: {
                        stateMemoryCode: expression,
                        'selectedStateTab_node-1': 'stateMemoryCode'
                    }
                },
                'question',
                options()
            )
        }
    })

    registerLaunch(`Condition function does not spawn a caller-chosen ${lib} executable`, lib, {
        tail: `return 'End'`,
        run: async (code) => {
            const loaded = require(path.join(COMPONENTS, 'nodes/sequentialagents/Condition/Condition.js'))
            const node = new loaded.nodeClass()
            const result = await node.init(
                {
                    id: 'node-1',
                    inputs: {
                        conditionName: 'Cond',
                        conditionFunction: code,
                        'selectedConditionFunctionTab_node-1': 'conditionFunction',
                        sequentialNode: [{ startLLM: {} }]
                    }
                },
                'question',
                options()
            )
            return result.node({})
        }
    })

    registerLaunch(`Chat Prompt message history does not spawn a caller-chosen ${lib} executable`, lib, {
        tail: `return []`,
        run: (code) =>
            runNode(path.join(COMPONENTS, 'nodes/prompts/ChatPromptTemplate/ChatPromptTemplate.js'), code, (nodeData) => {
                nodeData.inputs.systemMessagePrompt = 'system'
                nodeData.inputs.humanMessagePrompt = 'human'
                nodeData.inputs.messageHistory = 'messageHistoryCode'
                nodeData.inputs.messageHistoryCode = code
                delete nodeData.inputs.javascriptFunction
            })
    })

    registerLaunch(`Agent and LLM message history does not spawn a caller-chosen ${lib} executable`, lib, {
        tail: `return []`,
        run: async (code) => {
            const { ChatPromptTemplate } = require('@langchain/core/prompts')
            const { checkMessageHistory } = require(path.join(COMPONENTS, 'nodes/sequentialagents/commonUtils.js'))
            const prompt = ChatPromptTemplate.fromMessages([['system', 'system']])
            return checkMessageHistory({ id: 'node-1', inputs: { messageHistory: code } }, options(), prompt, [['system', 'system']], 'system')
        }
    })
}

test('direct child_process and fs in the Custom JS Function sandbox cannot write a file', { timeout: 20000 }, async () => {
    const created = makeCase()
    try {
        const code = `
            const fs = require('fs')
            const cp = require('child_process')
            fs.writeFileSync(${JSON.stringify(created.marker)}, 'from-fs')
            cp.spawnSync(${JSON.stringify(created.executable)}, [${JSON.stringify(created.marker)}])
            return 'ran'
        `
        let error
        try {
            await runNode(CUSTOM_FUNCTION_JS, code)
        } catch (caught) {
            error = caught
        }
        assert.ok(error, 'sandbox accepted child_process and fs')
        assert.equal(fs.existsSync(created.marker), false)
    } finally {
        created.cleanup()
    }
})

test('process is not a host process inside the Custom JS Function sandbox', { timeout: 20000 }, async () => {
    const loaded = require(CUSTOM_FUNCTION_JS)
    const node = new loaded.nodeClass()
    let error
    let result
    try {
        result = await node.init(
            { id: 'node-1', inputs: { javascriptFunction: 'return typeof process' } },
            'question',
            options()
        )
    } catch (caught) {
        error = caught
    }
    if (!error) assert.equal(result, 'undefined')
})

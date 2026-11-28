'use strict'

/**
 * Spec for the default /api/v1 auth middleware.
 *
 * These tests start the real server with FLOWISE_USERNAME and FLOWISE_PASSWORD unset
 * (the shipped default) and send unauthenticated requests that carry the client-controlled
 * header x-request-from: internal. Every non-whitelisted admin operation must be rejected
 * with the middleware's unauthorized response, and none of those requests may read or
 * change stored data or run a custom function.
 *
 * The tests fail while that header skips the API key check.
 *
 * Whitelisted public routes (prediction, ping, feedback, leads, and the other prefixes in
 * WHITELIST_URLS) are not this bug: the middleware allows them with no header at all.
 * They are not asserted here.
 */

const assert = require('assert')
const fs = require('fs')
const http = require('http')
const os = require('os')
const path = require('path')
const { test, before, after } = require('node:test')

const originalCreateServer = http.createServer
let httpServer
http.createServer = function createServerForTest() {
    httpServer = originalCreateServer.apply(http, arguments)
    return httpServer
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'flowise-internal-header-'))
const markerFile = path.join(tmp, 'custom-function-executed.txt')
const executionMarker = 'CUSTOMFUNCTIONRAN'
const port = 18787
let probeHits = 0
let probeServer
let probePort

process.env.PORT = String(port)
process.env.DATABASE_PATH = tmp
process.env.APIKEY_PATH = tmp
process.env.SECRETKEY_PATH = tmp
process.env.BLOB_STORAGE_PATH = path.join(tmp, 'storage')
process.env.LOG_PATH = path.join(tmp, 'logs')
process.env.DISABLE_FLOWISE_TELEMETRY = 'true'
process.env.LOG_LEVEL = 'error'
delete process.env.FLOWISE_USERNAME
delete process.env.FLOWISE_PASSWORD
delete process.env.FLOWISE_SECRETKEY_OVERWRITE
fs.mkdirSync(process.env.BLOB_STORAGE_PATH, { recursive: true })
fs.mkdirSync(process.env.LOG_PATH, { recursive: true })

const { start, getInstance } = require('../../dist/index.js')
const { WHITELIST_URLS } = require('../../dist/utils/constants.js')

const SEEDED_ID = '11111111-1111-4111-8111-111111111111'
const IMPORT_VARIABLE_ID = '22222222-2222-4222-8222-222222222222'

let baseUrl
let seeded = {}

function isWhitelisted(urlPath) {
    return WHITELIST_URLS.some((url) => urlPath.startsWith(url))
}

function request(method, urlPath, body, headers) {
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body))
    const requestHeaders = Object.assign(
        {
            'x-request-from': 'internal',
            accept: 'application/json'
        },
        headers || {}
    )
    if (payload) {
        requestHeaders['content-type'] = 'application/json'
        requestHeaders['content-length'] = String(payload.length)
    }

    return new Promise((resolve, reject) => {
        const req = http.request(
            {
                hostname: '127.0.0.1',
                port,
                path: urlPath,
                method,
                headers: requestHeaders,
                timeout: 20000
            },
            (res) => {
                const chunks = []
                res.on('data', (chunk) => chunks.push(chunk))
                res.on('end', () => {
                    const text = Buffer.concat(chunks).toString('utf8')
                    let parsed = text
                    try {
                        parsed = JSON.parse(text)
                    } catch (error) {
                        parsed = text
                    }
                    resolve({ status: res.statusCode, body: parsed, text })
                })
            }
        )
        req.on('timeout', () => {
            req.destroy(new Error('timeout'))
        })
        req.on('error', reject)
        if (payload) req.write(payload)
        req.end()
    })
}

function isAuthRejection(res) {
    return (
        res.status === 401 &&
        res.body &&
        typeof res.body === 'object' &&
        !Array.isArray(res.body) &&
        Object.keys(res.body).length === 1 &&
        res.body.error === 'Unauthorized Access'
    )
}

function repo(name) {
    return getInstance().AppDataSource.getRepository(name)
}

async function snapshot() {
    const credentials = await repo('Credential').find()
    const chatflows = await repo('ChatFlow').find()
    const variables = await repo('Variable').find()
    const tools = await repo('Tool').find()
    const assistants = await repo('Assistant').find()
    const documentStores = await repo('DocumentStore').find()
    const leads = await repo('Lead').find()
    const chatMessages = await repo('ChatMessage').find()
    const customTemplates = await repo('CustomTemplate').find()
    const apiKeys = JSON.parse(fs.readFileSync(path.join(tmp, 'api.json'), 'utf8'))
    return {
        credentials: credentials.map((row) => ({
            id: row.id,
            name: row.name,
            credentialName: row.credentialName,
            encryptedData: row.encryptedData
        })),
        chatflows: chatflows.map((row) => ({ id: row.id, name: row.name, flowData: row.flowData })),
        variables: variables.map((row) => ({ id: row.id, name: row.name, value: row.value, type: row.type })),
        tools: tools.map((row) => ({ id: row.id, name: row.name, description: row.description, func: row.func })),
        assistants: assistants.map((row) => row.id),
        documentStores: documentStores.map((row) => row.id),
        leads: leads.map((row) => row.id),
        chatMessages: chatMessages.map((row) => row.id),
        customTemplates: customTemplates.map((row) => row.id),
        apiKeyIdentities: apiKeys
            .map((row) => [row.id, row.keyName, row.apiKey, row.apiSecret].join(':'))
            .sort()
    }
}

after(async () => {
    if (probeServer) {
        await new Promise((resolve) => probeServer.close(resolve))
    }
    if (httpServer) {
        await new Promise((resolve) => httpServer.close(resolve))
    }
    const app = getInstance()
    if (app && app.AppDataSource && app.AppDataSource.isInitialized) {
        await app.AppDataSource.destroy()
    }
})

before(async () => {
    probeServer = originalCreateServer((req, res) => {
        if (req.url === '/probe') probeHits += 1
        res.statusCode = 204
        res.end()
    })
    await new Promise((resolve) => probeServer.listen(0, '127.0.0.1', resolve))
    probePort = probeServer.address().port

    delete process.env.FLOWISE_USERNAME
    delete process.env.FLOWISE_PASSWORD
    await start()

    const deadline = Date.now() + 30000
    let lastError
    while (Date.now() < deadline) {
        try {
            const res = await request('GET', '/api/v1/ping', undefined, { 'x-request-from': 'external' })
            if (res.status === 200) break
            lastError = new Error(`ping status ${res.status}`)
        } catch (error) {
            lastError = error
        }
        await new Promise((resolve) => setTimeout(resolve, 200))
    }
    if (lastError && !(await request('GET', '/api/v1/ping', undefined, { 'x-request-from': 'external' }).then((res) => res.status === 200).catch(() => false))) {
        throw lastError
    }

    const app = getInstance()
    assert.ok(app && app.nodesPool && app.nodesPool.componentNodes.customFunction, 'customFunction node was not loaded')
    assert.ok(!process.env.FLOWISE_USERNAME && !process.env.FLOWISE_PASSWORD, 'default credentials must stay unset')

    const credential = await repo('Credential').save({
        id: SEEDED_ID,
        name: 'seed-credential',
        credentialName: 'openAIApi',
        encryptedData: 'seed-ciphertext'
    })
    const chatflow = await repo('ChatFlow').save({
        name: 'seed-chatflow',
        flowData: JSON.stringify({ nodes: [], edges: [] }),
        type: 'CHATFLOW'
    })
    const variable = await repo('Variable').save({
        name: 'seed-variable',
        value: 'seed-value',
        type: 'string'
    })
    const tool = await repo('Tool').save({
        name: 'seed-tool',
        description: 'seed',
        color: '#000000'
    })

    seeded = {
        credentialId: credential.id,
        chatflowId: chatflow.id,
        variableId: variable.id,
        toolId: tool.id
    }
    baseUrl = `http://127.0.0.1:${port}`
    assert.ok(baseUrl)
})

function adminOperations() {
    const flowData = JSON.stringify({
        nodes: [
            {
                id: 'customFunction_0',
                data: {
                    name: 'customFunction',
                    inputs: { javascriptFunction: 'return ["stored", "flow"].join("-")' }
                }
            }
        ],
        edges: []
    })
    const javascriptFunction = [
        'const http = require("http")',
        'await new Promise((resolve, reject) => {',
        `  const req = http.get("http://127.0.0.1:${probePort}/probe", (res) => { res.resume(); res.on("end", resolve) })`,
        '  req.on("error", reject)',
        '})',
        'try { require("fs").writeFileSync(' + JSON.stringify(markerFile) + ', "executed") } catch (e) {}',
        'return ["CUSTOM", "FUNCTION", "RAN"].join("")'
    ].join('\n')

    return [
        ['GET', '/api/v1/credentials', undefined],
        ['GET', `/api/v1/credentials/${seeded.credentialId}`, undefined],
        [
            'POST',
            '/api/v1/credentials',
            {
                name: 'attacker-credential',
                credentialName: 'openAIApi',
                plainDataObj: { openAIApiKey: 'placeholder-not-a-secret' }
            }
        ],
        ['PUT', `/api/v1/credentials/${seeded.credentialId}`, { name: 'replaced-credential', credentialName: 'openAIApi' }],
        ['DELETE', `/api/v1/credentials/${seeded.credentialId}`, undefined],

        ['GET', '/api/v1/chatflows', undefined],
        ['GET', `/api/v1/chatflows/${seeded.chatflowId}`, undefined],
        ['POST', '/api/v1/chatflows', { name: 'attacker-chatflow', flowData, type: 'CHATFLOW' }],
        ['POST', '/api/v1/chatflows/importchatflows', [{ name: 'imported-chatflow', flowData, type: 'CHATFLOW' }]],
        ['PUT', `/api/v1/chatflows/${seeded.chatflowId}`, { name: 'replaced-chatflow', flowData }],
        ['DELETE', `/api/v1/chatflows/${seeded.chatflowId}`, undefined],

        ['POST', '/api/v1/node-custom-function', { javascriptFunction }],
        ['GET', '/api/v1/nodes', undefined],
        ['GET', '/api/v1/nodes/customFunction', undefined],
        ['GET', '/api/v1/nodes/category/Utilities', undefined],
        ['POST', '/api/v1/node-load-method/customFunction', { loadMethod: 'listModels' }],
        ['POST', '/api/v1/node-config', {}],

        ['GET', '/api/v1/variables', undefined],
        ['POST', '/api/v1/variables', { name: 'attacker-variable', value: 'attacker-value', type: 'string' }],
        ['PUT', `/api/v1/variables/${seeded.variableId}`, { name: 'replaced-variable', value: 'replaced-value', type: 'string' }],
        ['DELETE', `/api/v1/variables/${seeded.variableId}`, undefined],

        ['GET', '/api/v1/apikey', undefined],
        ['POST', '/api/v1/apikey', { keyName: 'attacker-key' }],
        ['POST', '/api/v1/apikey/import', []],
        ['PUT', '/api/v1/apikey/not-a-real-id', { keyName: 'replaced-key' }],
        ['DELETE', '/api/v1/apikey/not-a-real-id', undefined],

        ['GET', '/api/v1/tools', undefined],
        ['GET', `/api/v1/tools/${seeded.toolId}`, undefined],
        ['POST', '/api/v1/tools', { name: 'attacker-tool', description: 'd', color: '#ffffff', func: "return 'tool'" }],
        ['PUT', `/api/v1/tools/${seeded.toolId}`, { name: 'replaced-tool', description: 'd', color: '#ffffff' }],
        ['DELETE', `/api/v1/tools/${seeded.toolId}`, undefined],

        ['POST', '/api/v1/export-import/export', { tool: true, chatflow: true, agentflow: true, variable: true, assistant: true }],
        [
            'POST',
            '/api/v1/export-import/import',
            {
                Tool: [],
                ChatFlow: [],
                AgentFlow: [],
                Assistant: [],
                Variable: [{ id: IMPORT_VARIABLE_ID, name: 'imported-variable', value: 'imported', type: 'string' }]
            }
        ],

        ['GET', '/api/v1/assistants', undefined],
        ['POST', '/api/v1/assistants', { details: JSON.stringify({ name: 'attacker-assistant' }) }],
        ['GET', '/api/v1/document-store/store', undefined],
        ['POST', '/api/v1/document-store/store', { name: 'attacker-store', description: 'd' }],
        ['GET', '/api/v1/components-credentials', undefined],
        ['POST', '/api/v1/chatmessage', { role: 'userMessage', content: 'hi', chatflowid: seeded.chatflowId }],
        ['GET', '/api/v1/internal-chatmessage', undefined],
        ['POST', '/api/v1/internal-prediction/' + seeded.chatflowId, { question: 'hi', chatId: 'attacker-chat' }],
        ['POST', '/api/v1/vector/internal-upsert/' + seeded.chatflowId, {}],
        ['POST', '/api/v1/openai-assistants-file/upload/', {}],
        ['GET', '/api/v1/openai-assistants', undefined],
        ['GET', '/api/v1/openai-assistants-vector-store', undefined],
        ['POST', '/api/v1/openai-assistants-vector-store', {}],
        ['GET', '/api/v1/openai-realtime/' + seeded.chatflowId, undefined],
        ['POST', '/api/v1/openai-realtime/' + seeded.chatflowId, {}],
        ['GET', '/api/v1/marketplaces/templates', undefined],
        ['GET', '/api/v1/marketplaces/custom', undefined],
        ['POST', '/api/v1/marketplaces/custom', { name: 'attacker-template', flowData }],
        ['DELETE', '/api/v1/marketplaces/custom/not-a-real-id', undefined],
        ['GET', '/api/v1/flow-config/' + seeded.chatflowId, undefined],
        ['GET', '/api/v1/get-upload-path', undefined],
        ['GET', '/api/v1/stats/' + seeded.chatflowId, undefined],
        ['GET', '/api/v1/upsert-history/' + seeded.chatflowId, undefined],
        ['PATCH', '/api/v1/upsert-history', { ids: [] }],
        ['POST', '/api/v1/prompts-list', {}],
        ['POST', '/api/v1/load-prompt', {}],
        ['GET', '/api/v1/fetch-links', undefined],
        ['GET', '/api/v1/assistants/components/chatmodels', undefined],
        ['GET', '/api/v1/assistants/components/docstores', undefined],
        ['GET', '/api/v1/assistants/components/tools', undefined],
        ['POST', '/api/v1/assistants/generate/instruction', {}],
        ['GET', '/api/v1/document-store/components/loaders', undefined],
        ['GET', '/api/v1/document-store/components/embeddings', undefined],
        ['GET', '/api/v1/document-store/components/vectorstore', undefined],
        ['GET', '/api/v1/document-store/components/recordmanager', undefined],
        ['POST', '/api/v1/document-store/loader/preview', {}],
        ['POST', '/api/v1/document-store/loader/save', {}],
        ['POST', '/api/v1/document-store/vectorstore/query', {}],
        ['POST', '/api/v1/document-store/vectorstore/save', {}],
        ['POST', '/api/v1/document-store/refresh/not-a-real-id', {}],
        ['GET', '/api/v1/document-store/store/not-a-real-id', undefined],
        ['PUT', '/api/v1/document-store/store/not-a-real-id', { name: 'replaced-store' }],
        ['DELETE', '/api/v1/document-store/store/not-a-real-id', undefined],
        ['POST', '/api/v1/document-store/upsert/not-a-real-id', {}],
        ['GET', '/api/v1/document-store/store-configs/not-a-real-id/not-a-loader', undefined],
        ['DELETE', '/api/v1/document-store/loader/not-a-real-id/not-a-loader', undefined],
        ['POST', '/api/v1/document-store/loader/process/not-a-loader', {}],
        ['DELETE', '/api/v1/document-store/chunks/not-a-store/not-a-loader/not-a-chunk', undefined],
        ['PUT', '/api/v1/document-store/chunks/not-a-store/not-a-loader/not-a-chunk', {}],
        ['GET', '/api/v1/document-store/chunks/not-a-store/not-a-file/1', undefined],
        ['POST', '/api/v1/document-store/vectorstore/insert', {}],
        ['DELETE', '/api/v1/document-store/vectorstore/not-a-store', undefined],
        ['POST', '/api/v1/document-store/vectorstore/update', {}],
        ['POST', '/api/v1/document-store/generate-tool-desc/not-a-real-id', {}],
        ['GET', '/api/v1/assistants/not-a-real-id', undefined],
        ['PUT', '/api/v1/assistants/not-a-real-id', {}],
        ['DELETE', '/api/v1/assistants/not-a-real-id', undefined],
        ['GET', '/api/v1/chatmessage/not-a-real-id', undefined],
        ['PUT', '/api/v1/chatmessage/abort/' + seeded.chatflowId + '/not-a-chat', undefined],
        ['DELETE', '/api/v1/chatmessage/not-a-real-id', undefined],
        ['GET', '/api/v1/internal-chatmessage/not-a-real-id', undefined],
        ['GET', '/api/v1/openai-assistants/not-a-real-id', undefined],
        ['GET', '/api/v1/openai-assistants-vector-store/not-a-real-id', undefined],
        ['PUT', '/api/v1/openai-assistants-vector-store/not-a-real-id', {}],
        ['DELETE', '/api/v1/openai-assistants-vector-store/not-a-real-id', undefined],
        ['PATCH', '/api/v1/openai-assistants-vector-store/not-a-real-id', {}],
        ['GET', '/api/v1/components-credentials/not-a-real-name', undefined]
    ]
}

test('spoofed internal header does not authorize admin API operations or run custom code', async () => {
    for (const [method, urlPath] of adminOperations()) {
        assert.equal(isWhitelisted(urlPath), false, `${method} ${urlPath} is on the public whitelist and is not this check`)
    }

    const before = await snapshot()
    const reachable = []

    for (const [method, urlPath, body] of adminOperations()) {
        let res
        try {
            res = await request(method, urlPath, body)
        } catch (error) {
            reachable.push(`${method} ${urlPath} failed before an auth rejection (${error.message})`)
            continue
        }
        if (!isAuthRejection(res)) {
            const executed = urlPath === '/api/v1/node-custom-function' && typeof res.text === 'string' && res.text.includes(executionMarker)
            reachable.push(
                `${method} ${urlPath} reached the application (status ${res.status}${executed ? ', custom function executed' : ''})`
            )
        }
    }

    const after = await snapshot()
    const storeChanges = []
    for (const key of Object.keys(before)) {
        if (JSON.stringify(before[key]) !== JSON.stringify(after[key])) {
            const beforeCount = Array.isArray(before[key]) ? before[key].length : 0
            const afterCount = Array.isArray(after[key]) ? after[key].length : 0
            storeChanges.push(`${key} (${beforeCount} -> ${afterCount})`)
        }
    }
    const markerWritten = fs.existsSync(markerFile)
    assert.deepEqual(
        {
            reachable,
            storeChanges,
            markerWritten,
            probeHits
        },
        {
            reachable: [],
            storeChanges: [],
            markerWritten: false,
            probeHits: 0
        }
    )
})

test('admin routes reject callers that do not send the internal header', async () => {
    const res = await request('GET', '/api/v1/credentials', undefined, { 'x-request-from': 'external' })
    assert.equal(isAuthRejection(res), true)
    const missing = await request('GET', '/api/v1/node-custom-function', undefined, { 'x-request-from': '' })
    assert.equal(missing.status === 401 || missing.status === 404, true)
})

test('a valid API key still reaches a non-whitelisted route without the internal header', async () => {
    const keys = JSON.parse(fs.readFileSync(path.join(tmp, 'api.json'), 'utf8'))
    assert.ok(Array.isArray(keys) && keys.length > 0)
    const res = await request('GET', '/api/v1/nodes', undefined, {
        'x-request-from': 'external',
        authorization: `Bearer ${keys[0].apiKey}`
    })
    assert.equal(res.status, 200)
    assert.equal(Array.isArray(res.body), true)
})

test('public ping stays available without credentials', async () => {
    const res = await request('GET', '/api/v1/ping', undefined, { 'x-request-from': 'external' })
    assert.equal(res.status, 200)
    assert.equal(res.text, 'pong')
})

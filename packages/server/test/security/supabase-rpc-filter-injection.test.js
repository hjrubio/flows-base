'use strict'

/**
 * Security spec for unsandboxed evaluation of the Supabase RPC filter.
 *
 * These tests fail while the server compiles request-influenced filter text
 * with `new Function` and runs it during retrieval. They pass once that text
 * is no longer executed as JavaScript.
 *
 * The probe records whether attacker-controlled source ran in this process.
 * It does not invoke a shell. A thrown error after the probe is still a failure.
 */

const assert = require('node:assert/strict')
const path = require('path')
const test = require('node:test')
const { buildFlow } = require('../../dist/utils/index.js')

const SUPABASE_FILE = path.resolve(__dirname, '../../../components/dist/nodes/vectorstores/Supabase/Supabase.js')
const PROBE = '__supabaseRpcFilterProbe'
const PLACEHOLDER_URL = 'http://127.0.0.1:9'
const PLACEHOLDER_KEY = 'placeholder'

function installProbe() {
    const hits = []
    globalThis[PROBE] = (marker, execSyncType) => {
        hits.push({ marker, execSyncType })
    }
    return hits
}

function clearProbe() {
    delete globalThis[PROBE]
}

// Breaks out of filter("metadata->>user", "eq", "<value>") and, when evaluated,
// calls the probe with the type of child_process.execSync reached through
// process.mainModule.require. The trailing filter() keeps the chain a query
// builder so retrieval continues into the injected call.
function sessionBreakout(marker) {
    return (
        `x").limit((globalThis.${PROBE}("${marker}", ` +
        `typeof process.mainModule.require("child_process").execSync), 1)).filter("a","eq","b`
    )
}

function directFilter(marker) {
    return (
        `filter("a","eq","b").limit((globalThis.${PROBE}("${marker}", ` +
        `typeof process.mainModule.require("child_process").execSync), 1))`
    )
}

function flowNode({ filter, searchType, output }) {
    const template = new (require(SUPABASE_FILE).nodeClass)()
    return {
        id: 'supabase_0',
        data: {
            id: 'supabase_0',
            label: template.label,
            name: template.name,
            type: template.type,
            category: template.category,
            inputParams: template.inputs,
            inputAnchors: [],
            outputAnchors: [],
            inputs: {
                embeddings: '{{embeddings_0.data.instance}}',
                supabaseProjUrl: PLACEHOLDER_URL,
                tableName: 'documents',
                queryName: 'match_documents',
                supabaseApiKey: PLACEHOLDER_KEY,
                supabaseMetadataFilter: '',
                supabaseRPCFilter: filter,
                topK: '4',
                searchType,
                fetchK: '20',
                lambda: '0.5'
            },
            outputs: {
                output,
                searchType
            }
        }
    }
}

async function retrieveWithRequest({
    filter,
    searchType = 'similarity',
    output = 'retriever',
    sessionId = 'ordinary-session',
    chatId = 'ordinary-chat',
    overrideConfig = {},
    apiOverrideStatus = false,
    nodeOverrides = {},
    variableOverrides = [],
    availableVariables = []
}) {
    const hits = installProbe()
    const embeddings = {
        embedQuery: async () => [0.01, 0.02, 0.03],
        embedDocuments: async (texts) => texts.map(() => [0.01, 0.02, 0.03])
    }
    const supabase = flowNode({ filter, searchType, output })
    const embeddingsNode = {
        id: 'embeddings_0',
        data: {
            id: 'embeddings_0',
            name: 'openAIEmbeddings',
            inputs: {},
            instance: embeddings
        }
    }

    let retrievalError = null
    try {
        const nodes = await buildFlow({
            startingNodeIds: [supabase.id],
            reactFlowNodes: [embeddingsNode, supabase],
            reactFlowEdges: [],
            graph: { [supabase.id]: [] },
            depthQueue: { [supabase.id]: 0 },
            componentNodes: {
                supabase: { filePath: SUPABASE_FILE }
            },
            question: 'what is stored for this user?',
            chatHistory: [],
            chatId,
            sessionId,
            chatflowid: 'public-chatflow',
            appDataSource: {},
            overrideConfig,
            apiOverrideStatus,
            nodeOverrides,
            availableVariables,
            variableOverrides,
            cachePool: {},
            isUpsert: false
        })

        const instance = nodes.find((node) => node.id === supabase.id).data.instance
        assert.ok(instance, 'Supabase node did not initialize')

        try {
            if (output === 'vectorStore') {
                await instance.similaritySearch('what is stored for this user?', 4)
            } else {
                await instance.invoke('what is stored for this user?')
            }
        } catch (error) {
            // The placeholder Supabase URL refuses the HTTP call. Injection runs
            // while the query builder is assembled, before that refusal.
            retrievalError = error
        }

        return { hits: hits.slice(), retrievalError }
    } finally {
        clearProbe()
    }
}

function assertNotExecuted(result, marker) {
    const executed = result.hits.filter((hit) => hit.marker === marker)
    const retrievalNote = result.retrievalError ? ` (retrieval then failed: ${result.retrievalError.message.split('\n')[0]})` : ''
    assert.deepEqual(executed, [], `request data was evaluated as JavaScript during retrieval${retrievalNote}`)
}

const PER_USER_FILTER = 'filter("metadata->>user", "eq", "{{$flow.sessionId}}")'
const PER_CHAT_FILTER = 'filter("metadata->>user", "eq", "{{$flow.chatId}}")'
const PER_OVERRIDE_FIELD_FILTER = 'filter("metadata->>user", "eq", "{{$flow.userId}}")'
const PER_VAR_FILTER = 'filter("metadata->>user", "eq", "{{$vars.tenant}}")'

test('public prediction sessionId is not evaluated inside the Supabase RPC filter', async () => {
    const marker = 'sessionId'
    const payload = sessionBreakout(marker)
    const result = await retrieveWithRequest({
        filter: PER_USER_FILTER,
        sessionId: payload,
        overrideConfig: { sessionId: payload },
        apiOverrideStatus: false
    })
    assertNotExecuted(result, marker)
})

test('public prediction chatId is not evaluated inside the Supabase RPC filter', async () => {
    const marker = 'chatId'
    const result = await retrieveWithRequest({
        filter: PER_CHAT_FILTER,
        chatId: sessionBreakout(marker),
        apiOverrideStatus: false
    })
    assertNotExecuted(result, marker)
})

test('overrideConfig fields copied into flow variables are not evaluated inside the Supabase RPC filter', async () => {
    const marker = 'userId'
    const result = await retrieveWithRequest({
        filter: PER_OVERRIDE_FIELD_FILTER,
        overrideConfig: { userId: sessionBreakout(marker) },
        apiOverrideStatus: false
    })
    assertNotExecuted(result, marker)
})

test('an enabled supabaseRPCFilter API override is not evaluated as JavaScript', async () => {
    const marker = 'override'
    const result = await retrieveWithRequest({
        filter: 'filter("metadata->>user", "eq", "stored-user")',
        overrideConfig: { supabaseRPCFilter: directFilter(marker) },
        apiOverrideStatus: true,
        nodeOverrides: {
            Supabase: [{ name: 'supabaseRPCFilter', enabled: true }]
        }
    })
    assertNotExecuted(result, marker)
})

test('an enabled variable override is not evaluated inside the Supabase RPC filter', async () => {
    const marker = 'var'
    const result = await retrieveWithRequest({
        filter: PER_VAR_FILTER,
        overrideConfig: { vars: { tenant: sessionBreakout(marker) } },
        variableOverrides: [{ name: 'tenant', enabled: true, type: 'static' }],
        apiOverrideStatus: false
    })
    assertNotExecuted(result, marker)
})

test('MMR retrieval does not evaluate request data inside the Supabase RPC filter', async () => {
    const marker = 'mmr'
    const payload = sessionBreakout(marker)
    const result = await retrieveWithRequest({
        filter: PER_USER_FILTER,
        searchType: 'mmr',
        sessionId: payload,
        overrideConfig: { sessionId: payload },
        apiOverrideStatus: false
    })
    assertNotExecuted(result, marker)
})

import { flatten } from 'lodash'
import { v4 as uuidv4 } from 'uuid'
import { createClient } from '@supabase/supabase-js'
import { Document } from '@langchain/core/documents'
import { Embeddings } from '@langchain/core/embeddings'
import { SupabaseVectorStore, SupabaseLibArgs, SupabaseFilterRPCCall } from '@langchain/community/vectorstores/supabase'
import { ICommonObject, INode, INodeData, INodeOutputsValue, INodeParams, IndexingResult } from '../../../src/Interface'
import { getBaseClasses, getCredentialData, getCredentialParam } from '../../../src/utils'
import { addMMRInputParams, resolveVectorStoreOrRetriever } from '../VectorStoreUtils'
import { index } from '../../../src/indexing'

class Supabase_VectorStores implements INode {
    label: string
    name: string
    version: number
    description: string
    type: string
    icon: string
    category: string
    badge: string
    baseClasses: string[]
    inputs: INodeParams[]
    credential: INodeParams
    outputs: INodeOutputsValue[]

    constructor() {
        this.label = 'Supabase'
        this.name = 'supabase'
        this.version = 4.0
        this.type = 'Supabase'
        this.icon = 'supabase.svg'
        this.category = 'Vector Stores'
        this.description = 'Upsert embedded data and perform similarity or mmr search upon query using Supabase via pgvector extension'
        this.baseClasses = [this.type, 'VectorStoreRetriever', 'BaseRetriever']
        this.credential = {
            label: 'Connect Credential',
            name: 'credential',
            type: 'credential',
            credentialNames: ['supabaseApi']
        }
        this.inputs = [
            {
                label: 'Document',
                name: 'document',
                type: 'Document',
                list: true,
                optional: true
            },
            {
                label: 'Embeddings',
                name: 'embeddings',
                type: 'Embeddings'
            },
            {
                label: 'Record Manager',
                name: 'recordManager',
                type: 'RecordManager',
                description: 'Keep track of the record to prevent duplication',
                optional: true
            },
            {
                label: 'Supabase Project URL',
                name: 'supabaseProjUrl',
                type: 'string'
            },
            {
                label: 'Table Name',
                name: 'tableName',
                type: 'string'
            },
            {
                label: 'Query Name',
                name: 'queryName',
                type: 'string'
            },
            {
                label: 'Supabase Metadata Filter',
                name: 'supabaseMetadataFilter',
                type: 'json',
                optional: true,
                additionalParams: true
            },
            {
                label: 'Supabase RPC Filter',
                name: 'supabaseRPCFilter',
                type: 'string',
                rows: 4,
                placeholder: `filter("metadata->a::int", "gt", 5)
.filter("metadata->c::int", "gt", 7)
.filter("metadata->>stuff", "eq", "right");`,
                description:
                    'Query builder-style filtering. If this is set, will override the metadata filter. Refer <a href="https://js.langchain.com/v0.1/docs/integrations/vectorstores/supabase/#metadata-query-builder-filtering" target="_blank">here</a> for more information',
                optional: true,
                additionalParams: true
            },
            {
                label: 'Top K',
                name: 'topK',
                description: 'Number of top results to fetch. Default to 4',
                placeholder: '4',
                type: 'number',
                additionalParams: true,
                optional: true
            }
        ]
        addMMRInputParams(this.inputs)
        this.outputs = [
            {
                label: 'Supabase Retriever',
                name: 'retriever',
                baseClasses: this.baseClasses
            },
            {
                label: 'Supabase Vector Store',
                name: 'vectorStore',
                baseClasses: [this.type, ...getBaseClasses(SupabaseVectorStore)]
            }
        ]
    }

    //@ts-ignore
    vectorStoreMethods = {
        async upsert(nodeData: INodeData, options: ICommonObject): Promise<Partial<IndexingResult>> {
            const supabaseProjUrl = nodeData.inputs?.supabaseProjUrl as string
            const tableName = nodeData.inputs?.tableName as string
            const queryName = nodeData.inputs?.queryName as string
            const docs = nodeData.inputs?.document as Document[]
            const embeddings = nodeData.inputs?.embeddings as Embeddings
            const recordManager = nodeData.inputs?.recordManager

            const credentialData = await getCredentialData(nodeData.credential ?? '', options)
            const supabaseApiKey = getCredentialParam('supabaseApiKey', credentialData, nodeData)

            const client = createClient(supabaseProjUrl, supabaseApiKey)

            const flattenDocs = docs && docs.length ? flatten(docs) : []
            const finalDocs = []
            for (let i = 0; i < flattenDocs.length; i += 1) {
                if (flattenDocs[i] && flattenDocs[i].pageContent) {
                    finalDocs.push(new Document(flattenDocs[i]))
                }
            }

            try {
                if (recordManager) {
                    const vectorStore = await SupabaseUpsertVectorStore.fromExistingIndex(embeddings, {
                        client,
                        tableName: tableName,
                        queryName: queryName
                    })
                    await recordManager.createSchema()
                    const res = await index({
                        docsSource: finalDocs,
                        recordManager,
                        vectorStore,
                        options: {
                            cleanup: recordManager?.cleanup,
                            sourceIdKey: recordManager?.sourceIdKey ?? 'source',
                            vectorStoreName: tableName + '_' + queryName
                        }
                    })
                    return res
                } else {
                    await SupabaseUpsertVectorStore.fromDocuments(finalDocs, embeddings, {
                        client,
                        tableName: tableName,
                        queryName: queryName
                    })
                    return { numAdded: finalDocs.length, addedDocs: finalDocs }
                }
            } catch (e) {
                throw new Error(e)
            }
        },
        async delete(nodeData: INodeData, ids: string[], options: ICommonObject): Promise<void> {
            const supabaseProjUrl = nodeData.inputs?.supabaseProjUrl as string
            const tableName = nodeData.inputs?.tableName as string
            const queryName = nodeData.inputs?.queryName as string
            const embeddings = nodeData.inputs?.embeddings as Embeddings
            const recordManager = nodeData.inputs?.recordManager

            const credentialData = await getCredentialData(nodeData.credential ?? '', options)
            const supabaseApiKey = getCredentialParam('supabaseApiKey', credentialData, nodeData)

            const client = createClient(supabaseProjUrl, supabaseApiKey)

            const supabaseStore = new SupabaseVectorStore(embeddings, {
                client,
                tableName: tableName,
                queryName: queryName
            })

            try {
                if (recordManager) {
                    const vectorStoreName = tableName + '_' + queryName
                    await recordManager.createSchema()
                    ;(recordManager as any).namespace = (recordManager as any).namespace + '_' + vectorStoreName
                    const keys: string[] = await recordManager.listKeys({})

                    await supabaseStore.delete({ ids: keys })
                    await recordManager.deleteKeys(keys)
                } else {
                    await supabaseStore.delete({ ids })
                }
            } catch (e) {
                throw new Error(e)
            }
        }
    }

    async init(nodeData: INodeData, _: string, options: ICommonObject): Promise<any> {
        const supabaseProjUrl = nodeData.inputs?.supabaseProjUrl as string
        const tableName = nodeData.inputs?.tableName as string
        const queryName = nodeData.inputs?.queryName as string
        const embeddings = nodeData.inputs?.embeddings as Embeddings
        const supabaseMetadataFilter = nodeData.inputs?.supabaseMetadataFilter
        const supabaseRPCFilter = nodeData.inputs?.supabaseRPCFilter

        const credentialData = await getCredentialData(nodeData.credential ?? '', options)
        const supabaseApiKey = getCredentialParam('supabaseApiKey', credentialData, nodeData)

        const client = createClient(supabaseProjUrl, supabaseApiKey)

        const obj: SupabaseLibArgs = {
            client,
            tableName,
            queryName
        }

        if (supabaseMetadataFilter) {
            const metadatafilter = typeof supabaseMetadataFilter === 'object' ? supabaseMetadataFilter : JSON.parse(supabaseMetadataFilter)
            obj.filter = metadatafilter
        }

        if (supabaseRPCFilter) {
            let calls: RPCFilterCall[] | undefined
            let parseError: Error | undefined
            try {
                calls = parseRPCFilter(String(supabaseRPCFilter))
            } catch (e) {
                parseError = e as Error
            }
            obj.filter = (rpc: SupabaseFilterRPCCall) => {
                // Fail closed: an unparseable filter must never fall back to an unfiltered query
                if (!calls) throw parseError ?? new Error('Invalid Supabase RPC Filter')
                return applyRPCFilter(rpc, calls)
            }
        }

        const vectorStore = await SupabaseVectorStore.fromExistingIndex(embeddings, obj)

        return resolveVectorStoreOrRetriever(nodeData, vectorStore, obj.filter)
    }
}

type RPCFilterValue = string | number | boolean | null | RPCFilterValue[] | { [key: string]: RPCFilterValue }

interface RPCFilterCall {
    method: string
    args: RPCFilterValue[]
}

// Filter and transform methods of the PostgREST query builder that the RPC Filter may call
const ALLOWED_RPC_FILTER_METHODS = new Set([
    'eq',
    'neq',
    'gt',
    'gte',
    'lt',
    'lte',
    'like',
    'likeAllOf',
    'likeAnyOf',
    'ilike',
    'ilikeAllOf',
    'ilikeAnyOf',
    'is',
    'in',
    'contains',
    'containedBy',
    'rangeGt',
    'rangeGte',
    'rangeLt',
    'rangeLte',
    'rangeAdjacent',
    'overlaps',
    'textSearch',
    'match',
    'not',
    'or',
    'filter',
    'order',
    'limit',
    'range'
])

/**
 * Parses a query builder chain such as `filter("metadata->a::int", "gt", 5).or("a.eq.1,b.eq.2")`
 * into a list of method calls. Only allowlisted method names and literal arguments
 * (strings, numbers, booleans, null, arrays and objects of those) are accepted; the text is never evaluated.
 */
const parseRPCFilter = (input: string): RPCFilterCall[] => {
    let pos = 0

    const fail = (message: string): never => {
        throw new Error(`Invalid Supabase RPC Filter at position ${pos}: ${message}`)
    }

    const skipWhitespace = () => {
        while (pos < input.length && /\s/.test(input[pos])) pos += 1
    }

    const expect = (char: string) => {
        skipWhitespace()
        if (input[pos] !== char) fail(`expected "${char}"`)
        pos += 1
    }

    const parseIdentifier = (): string => {
        skipWhitespace()
        const match = /^[A-Za-z_][A-Za-z0-9_]*/.exec(input.slice(pos))
        if (!match) return fail('expected an identifier')
        pos += match[0].length
        return match[0]
    }

    const parseString = (): string => {
        const quote = input[pos]
        pos += 1
        let result = ''
        while (pos < input.length) {
            const char = input[pos]
            if (char === quote) {
                pos += 1
                return result
            }
            if (quote === '`' && char === '$' && input[pos + 1] === '{') fail('template expressions are not allowed')
            if (char === '\\') {
                const next = input[pos + 1]
                if (next === undefined) break
                const escapes: Record<string, string> = { n: '\n', r: '\r', t: '\t', b: '\b', f: '\f', v: '\v', '0': '\0' }
                if (next === 'u') {
                    const hex = input.slice(pos + 2, pos + 6)
                    if (!/^[0-9a-fA-F]{4}$/.test(hex)) fail('invalid unicode escape')
                    result += String.fromCharCode(parseInt(hex, 16))
                    pos += 6
                    continue
                }
                result += escapes[next] ?? next
                pos += 2
                continue
            }
            result += char
            pos += 1
        }
        return fail('unterminated string')
    }

    const parseValue = (): RPCFilterValue => {
        skipWhitespace()
        const char = input[pos]
        if (char === '"' || char === "'" || char === '`') return parseString()
        if (char === '[') {
            pos += 1
            const items: RPCFilterValue[] = []
            skipWhitespace()
            while (input[pos] !== ']') {
                items.push(parseValue())
                skipWhitespace()
                if (input[pos] === ',') {
                    pos += 1
                    skipWhitespace()
                } else if (input[pos] !== ']') {
                    fail('expected "," or "]"')
                }
            }
            pos += 1
            return items
        }
        if (char === '{') {
            pos += 1
            const result: { [key: string]: RPCFilterValue } = {}
            skipWhitespace()
            while (input[pos] !== '}') {
                skipWhitespace()
                const key = input[pos] === '"' || input[pos] === "'" ? parseString() : parseIdentifier()
                expect(':')
                Object.defineProperty(result, key, { value: parseValue(), enumerable: true, writable: true, configurable: true })
                skipWhitespace()
                if (input[pos] === ',') {
                    pos += 1
                    skipWhitespace()
                } else if (input[pos] !== '}') {
                    fail('expected "," or "}"')
                }
            }
            pos += 1
            return result
        }
        const numberMatch = /^-?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/.exec(input.slice(pos))
        if (numberMatch) {
            const value = Number(numberMatch[0])
            if (!Number.isFinite(value)) fail('number out of range')
            pos += numberMatch[0].length
            return value
        }
        const keywordMatch = /^(true|false|null)\b/.exec(input.slice(pos))
        if (keywordMatch) {
            pos += keywordMatch[0].length
            return keywordMatch[0] === 'null' ? null : keywordMatch[0] === 'true'
        }
        return fail('expected a string, number, boolean, null, array or object literal')
    }

    const calls: RPCFilterCall[] = []
    skipWhitespace()
    while (pos < input.length) {
        if (calls.length) expect('.')
        const method = parseIdentifier()
        if (!ALLOWED_RPC_FILTER_METHODS.has(method)) fail(`method "${method}" is not allowed`)
        expect('(')
        const args: RPCFilterValue[] = []
        skipWhitespace()
        while (input[pos] !== ')') {
            args.push(parseValue())
            skipWhitespace()
            if (input[pos] === ',') {
                pos += 1
                skipWhitespace()
            } else if (input[pos] !== ')') {
                fail('expected "," or ")"')
            }
        }
        pos += 1
        calls.push({ method, args })
        skipWhitespace()
        if (input[pos] === ';') {
            pos += 1
            skipWhitespace()
            if (pos < input.length) fail('unexpected input after ";"')
        }
    }
    if (!calls.length) fail('no filter methods found')
    return calls
}

const applyRPCFilter = (rpc: SupabaseFilterRPCCall, calls: RPCFilterCall[]): SupabaseFilterRPCCall => {
    let builder: any = rpc
    for (const { method, args } of calls) {
        if (!ALLOWED_RPC_FILTER_METHODS.has(method) || typeof builder?.[method] !== 'function') {
            throw new Error(`Supabase RPC Filter method "${method}" is not supported`)
        }
        builder = builder[method](...args)
    }
    return builder
}

class SupabaseUpsertVectorStore extends SupabaseVectorStore {
    async addVectors(vectors: number[][], documents: Document[], options?: { ids?: string[] | number[] }): Promise<string[]> {
        if (vectors.length === 0) {
            return []
        }
        const rows = vectors.map((embedding, idx) => ({
            content: documents[idx].pageContent,
            embedding,
            metadata: documents[idx].metadata
        }))

        let returnedIds: string[] = []
        for (let i = 0; i < rows.length; i += this.upsertBatchSize) {
            const chunk = rows.slice(i, i + this.upsertBatchSize).map((row, j) => {
                if (options?.ids) {
                    return { id: options.ids[i + j], ...row }
                }
                return row
            })

            let res = await this.client.from(this.tableName).upsert(chunk).select()

            if (res.error) {
                // If the error is due to null value in column "id", we will generate a new id for the row
                if (res.error.message.includes(`null value in column "id"`)) {
                    const chunk = rows.slice(i, i + this.upsertBatchSize).map((row, y) => {
                        if (options?.ids) {
                            return { id: options.ids[i + y], ...row }
                        }
                        return { id: uuidv4(), ...row }
                    })
                    res = await this.client.from(this.tableName).upsert(chunk).select()

                    if (res.error) {
                        throw new Error(`Error inserting: ${res.error.message} ${res.status} ${res.statusText}`)
                    }
                } else {
                    throw new Error(`Error inserting: ${res.error.message} ${res.status} ${res.statusText}`)
                }
            }

            if (res.data) {
                returnedIds = returnedIds.concat(res.data.map((row) => row.id))
            }
        }

        return returnedIds
    }
}

module.exports = { nodeClass: Supabase_VectorStores }

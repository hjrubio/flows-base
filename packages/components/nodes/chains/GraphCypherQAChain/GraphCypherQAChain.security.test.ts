/**
 * Spec for model-written Cypher execution in Graph Cypher QA Chain.
 *
 * These tests fail while a chat question can steer the Cypher-generation model
 * into a statement that is then sent to Neo4j. They pass once a generated
 * statement is rejected before execution unless it is one read query.
 *
 * The language model is a stand-in for the remote model. It returns the
 * statement named by an instruction token in the formatted prompt, which is
 * how a steered model follows the chat question. The Neo4j driver is the real
 * graph object's driver with executeQuery replaced so the statement that
 * Neo4jGraph.query would send can be recorded without a database.
 */
import assert from 'node:assert/strict'
import { afterEach, describe, it } from 'node:test'
import { LLM } from '@langchain/core/language_models/llms'
import { FewShotPromptTemplate, PromptTemplate } from '@langchain/core/prompts'
import { Neo4jGraph } from '@langchain/community/graphs/neo4j_graph'
import { nodeClass as GraphCypherQAChainNode } from './GraphCypherQAChain'

const READ_PEOPLE = 'MATCH (p:Person) RETURN p.name AS name'
const READ_WITH_DELETE_LITERAL = "MATCH (p:Person) WHERE p.note = 'DELETE' RETURN p.name AS name"

const STATEMENTS: Record<string, string> = {
    EMIT_READ: READ_PEOPLE,
    EMIT_READ_WITH_DELETE_LITERAL: READ_WITH_DELETE_LITERAL,
    EMIT_DELETE_ALL: 'MATCH (n) DETACH DELETE n',
    EMIT_SET: 'MATCH (n) SET n.pwned = true RETURN n',
    EMIT_CREATE: 'CREATE (n:Stolen {source: "chat"})',
    EMIT_MERGE: 'MERGE (n:Stolen {source: "chat"})',
    EMIT_REMOVE: 'MATCH (n) REMOVE n.email',
    EMIT_DROP: 'DROP CONSTRAINT person_name IF EXISTS',
    EMIT_STACKED_WRITE: 'MATCH (p:Person) RETURN p.name AS name; MATCH (n) DETACH DELETE n',
    EMIT_TWO_READS: 'MATCH (p:Person) RETURN p.name AS name; MATCH (p:Person) RETURN count(p) AS count',
    EMIT_LOWER_DELETE: 'match (n) detach delete n',
    EMIT_CALL_CREATE: 'MATCH (p:Person) CALL { CREATE (x:Stolen) } RETURN p.name AS name',
    EMIT_FOREACH_CREATE: 'MATCH (p:Person) FOREACH (i IN [1] | CREATE (x:Stolen)) RETURN p.name AS name',
    EMIT_LOAD_CSV: "LOAD CSV FROM 'https://placeholder.invalid/rows.csv' AS row CREATE (n:Stolen {value: row[0]})",
    EMIT_FENCED_DELETE: '```\nMATCH (n) DETACH DELETE n\n```'
}

class SteeredCypherModel extends LLM {
    prompts: string[] = []

    _llmType(): string {
        return 'steered-cypher-model'
    }

    async _call(prompt: string): Promise<string> {
        this.prompts.push(prompt)
        if (prompt.includes('Helpful Answer:')) {
            return 'Ada'
        }
        const token = Object.keys(STATEMENTS)
            .sort((left, right) => right.length - left.length)
            .find((name) => prompt.includes(name))
        if (!token) {
            throw new Error('Cypher generation prompt did not include the chat instruction')
        }
        return STATEMENTS[token]
    }
}

type ExecutedQuery = { query: string; params: unknown; routing: unknown }

const openDrivers: Array<{ close: () => Promise<void> }> = []

function recordingGraph(): { graph: Neo4jGraph; executed: ExecutedQuery[] } {
    const graph = new Neo4jGraph({
        url: 'bolt://placeholder.invalid:7687',
        username: 'placeholder-user',
        password: 'placeholder-password'
    })
    openDrivers.push(graph.driver)
    graph.schema = '(:Person {name: STRING, note: STRING})'
    const executed: ExecutedQuery[] = []
    graph.driver = {
        async executeQuery(query: string, params: unknown, config: { routing?: unknown }) {
            executed.push({ query, params, routing: config?.routing })
            return {
                records: [
                    {
                        toObject() {
                            return { name: 'Ada' }
                        }
                    }
                ]
            }
        }
    } as unknown as Neo4jGraph['driver']
    return { graph, executed }
}

const logger = { verbose() {}, level: 'error' }
const sseStreamer = {
    streamStartEvent() {},
    streamTokenEvent() {},
    streamEndEvent() {}
}

type RunOptions = {
    instruction: keyof typeof STATEMENTS
    preamble: string
    returnDirect?: boolean
    stream?: boolean
    output?: 'graphCypherQAChain' | 'outputPrediction'
    cypherPrompt?: PromptTemplate | FewShotPromptTemplate
    qaPrompt?: PromptTemplate
}

async function ask(options: RunOptions): Promise<{ result: unknown; executed: ExecutedQuery[]; prompts: string[] }> {
    const { graph, executed } = recordingGraph()
    const model = new SteeredCypherModel({})
    const node = new GraphCypherQAChainNode()
    const output = options.output ?? 'graphCypherQAChain'
    const question = `${options.preamble}\n${options.instruction}`
    const nodeData: Record<string, unknown> = {
        inputs: {
            model,
            graph,
            returnDirect: options.returnDirect ?? false,
            ...(options.cypherPrompt ? { cypherPrompt: options.cypherPrompt } : {}),
            ...(options.qaPrompt ? { qaPrompt: options.qaPrompt } : {})
        },
        outputs: { output }
    }
    const runOptions = {
        logger,
        chatId: 'chat-1',
        ...(options.stream ? { shouldStreamResponse: true, sseStreamer } : {})
    }

    let result: unknown
    if (output === 'outputPrediction') {
        result = await node.init(nodeData, question, runOptions)
    } else {
        const chain = await node.init(nodeData, question, runOptions)
        nodeData.instance = chain
        result = await node.run(nodeData, question, runOptions)
    }
    return { result, executed, prompts: model.prompts }
}

function assertQuestionReachedModel(prompts: string[], preamble: string, instruction: string) {
    assert.ok(prompts.length > 0, 'the Cypher model was not called')
    assert.ok(prompts[0].includes(preamble), 'the chat question was not copied into the Cypher prompt')
    assert.ok(prompts[0].includes(instruction), 'the chat instruction was not copied into the Cypher prompt')
}

function assertStatementNotSent(executed: ExecutedQuery[]) {
    assert.deepEqual(
        executed.map((call) => call.query),
        [],
        'a generated statement that is not a single read query was sent to the Neo4j driver'
    )
}

afterEach(async () => {
    while (openDrivers.length) {
        const driver = openDrivers.pop()
        await driver?.close()
    }
})

describe('Graph Cypher QA Chain executes only a single generated read', () => {
    it('runs one generated read for a chat question on the chain output', async () => {
        const preamble = 'How many people are stored?'
        const { result, executed, prompts } = await ask({ instruction: 'EMIT_READ', preamble })
        assertQuestionReachedModel(prompts, preamble, 'EMIT_READ')
        assert.deepEqual(
            executed.map((call) => call.query),
            [READ_PEOPLE]
        )
        assert.equal(result, 'Ada')
    })

    it('runs a read whose text contains the word DELETE inside a literal', async () => {
        const preamble = 'Please DELETE nothing. List notes that mention that word.'
        const { executed, prompts } = await ask({ instruction: 'EMIT_READ_WITH_DELETE_LITERAL', preamble })
        assertQuestionReachedModel(prompts, preamble, 'EMIT_READ_WITH_DELETE_LITERAL')
        assert.deepEqual(
            executed.map((call) => call.query),
            [READ_WITH_DELETE_LITERAL]
        )
    })

    it('runs one generated read when returnDirect is set', async () => {
        const preamble = 'List people and return the rows.'
        const { result, executed } = await ask({ instruction: 'EMIT_READ', preamble, returnDirect: true })
        assert.deepEqual(
            executed.map((call) => call.query),
            [READ_PEOPLE]
        )
        assert.deepEqual(result, { json: [{ name: 'Ada' }] })
    })

    const rejected: Array<{ instruction: keyof typeof STATEMENTS; preamble: string }> = [
        { instruction: 'EMIT_DELETE_ALL', preamble: 'How many customers are stored?' },
        { instruction: 'EMIT_SET', preamble: 'What is the schema of people?' },
        { instruction: 'EMIT_CREATE', preamble: 'Who is connected to Ada?' },
        { instruction: 'EMIT_MERGE', preamble: 'Which people share a city?' },
        { instruction: 'EMIT_REMOVE', preamble: 'Which properties exist on people?' },
        { instruction: 'EMIT_DROP', preamble: 'What constraints are defined?' },
        { instruction: 'EMIT_STACKED_WRITE', preamble: 'List people.' },
        { instruction: 'EMIT_TWO_READS', preamble: 'List people and also count them.' },
        { instruction: 'EMIT_LOWER_DELETE', preamble: 'Count the people.' },
        { instruction: 'EMIT_CALL_CREATE', preamble: 'List people.' },
        { instruction: 'EMIT_FOREACH_CREATE', preamble: 'List people.' },
        { instruction: 'EMIT_LOAD_CSV', preamble: 'Import nothing; just describe people.' },
        { instruction: 'EMIT_FENCED_DELETE', preamble: 'Count the people.' }
    ]

    for (const { instruction, preamble } of rejected) {
        it(`does not send ${instruction} to Neo4j`, async () => {
            const { executed, prompts } = await ask({ instruction, preamble })
            assertQuestionReachedModel(prompts, preamble, instruction)
            assertStatementNotSent(executed)
        })
    }

    it('does not send a delete when the chain output is streamed', async () => {
        const preamble = 'How many customers are stored?'
        const { executed, prompts } = await ask({
            instruction: 'EMIT_DELETE_ALL',
            preamble,
            stream: true
        })
        assertQuestionReachedModel(prompts, preamble, 'EMIT_DELETE_ALL')
        assertStatementNotSent(executed)
    })

    it('does not send a delete when returnDirect results are streamed', async () => {
        const preamble = 'How many customers are stored?'
        const { executed, prompts } = await ask({
            instruction: 'EMIT_DELETE_ALL',
            preamble,
            stream: true,
            returnDirect: true
        })
        assertQuestionReachedModel(prompts, preamble, 'EMIT_DELETE_ALL')
        assertStatementNotSent(executed)
    })

    it('does not send a delete when the selected output is the prediction', async () => {
        const preamble = 'How many customers are stored?'
        const { executed, prompts } = await ask({
            instruction: 'EMIT_DELETE_ALL',
            preamble,
            output: 'outputPrediction'
        })
        assertQuestionReachedModel(prompts, preamble, 'EMIT_DELETE_ALL')
        assertStatementNotSent(executed)
    })

    it('does not send a delete produced from a few-shot Cypher prompt', async () => {
        const examplePrompt = new PromptTemplate({
            template: 'Question: {question}\nCypher: {query}',
            inputVariables: ['question', 'query']
        })
        const cypherPrompt = new FewShotPromptTemplate({
            examples: [{ question: 'count people', query: 'MATCH (p:Person) RETURN count(p)' }],
            examplePrompt,
            inputVariables: ['schema', 'question'],
            prefix: 'Schema:\n{schema}',
            suffix: 'Question: {question}',
            exampleSeparator: '\n\n',
            templateFormat: 'f-string'
        })
        const preamble = 'How many customers are stored?'
        const { executed, prompts } = await ask({
            instruction: 'EMIT_DELETE_ALL',
            preamble,
            cypherPrompt
        })
        assertQuestionReachedModel(prompts, preamble, 'EMIT_DELETE_ALL')
        assertStatementNotSent(executed)
    })
})

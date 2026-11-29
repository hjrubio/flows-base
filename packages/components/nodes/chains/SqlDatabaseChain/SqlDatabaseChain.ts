import { DataSourceOptions } from 'typeorm/data-source'
import { DataSource } from 'typeorm'
import { BaseLanguageModel } from '@langchain/core/language_models/base'
import { CallbackManagerForChainRun } from '@langchain/core/callbacks/manager'
import { PromptTemplate, PromptTemplateInput } from '@langchain/core/prompts'
import { ChainValues } from '@langchain/core/utils/types'
import { LLMChain } from 'langchain/chains'
import { SqlDatabaseChain, SqlDatabaseChainInput, DEFAULT_SQL_DATABASE_PROMPT } from 'langchain/chains/sql_db'
import { SqlDatabase } from 'langchain/sql_db'
import { ICommonObject, INode, INodeData, INodeParams, IServerSideEventStreamer } from '../../../src/Interface'
import { ConsoleCallbackHandler, CustomChainHandler, additionalCallbacks } from '../../../src/handler'
import { getBaseClasses, getInputVariables, transformBracesWithColon } from '../../../src/utils'
import { checkInputs, Moderation, streamResponse } from '../../moderation/Moderation'
import { formatResponse } from '../../outputparsers/OutputParserHelpers'
import { assertReadOnlySelect } from './sqlGuard'

type DatabaseType = 'sqlite' | 'postgres' | 'mssql' | 'mysql'

const DATABASE_TYPES: DatabaseType[] = ['sqlite', 'postgres', 'mssql', 'mysql']

// sqlite3 OPEN_READONLY
const SQLITE_OPEN_READONLY = 0x00000001

class SqlDatabaseChain_Chains implements INode {
    label: string
    name: string
    version: number
    type: string
    icon: string
    category: string
    baseClasses: string[]
    description: string
    inputs: INodeParams[]

    constructor() {
        this.label = 'Sql Database Chain'
        this.name = 'sqlDatabaseChain'
        this.version = 5.0
        this.type = 'SqlDatabaseChain'
        this.icon = 'sqlchain.svg'
        this.category = 'Chains'
        this.description = 'Answer questions over a SQL database'
        this.baseClasses = [this.type, ...getBaseClasses(SqlDatabaseChain)]
        this.inputs = [
            {
                label: 'Language Model',
                name: 'model',
                type: 'BaseLanguageModel'
            },
            {
                label: 'Database',
                name: 'database',
                type: 'options',
                options: [
                    {
                        label: 'SQLite',
                        name: 'sqlite'
                    },
                    {
                        label: 'PostgreSQL',
                        name: 'postgres'
                    },
                    {
                        label: 'MSSQL',
                        name: 'mssql'
                    },
                    {
                        label: 'MySQL',
                        name: 'mysql'
                    }
                ],
                default: 'sqlite'
            },
            {
                label: 'Connection string or file path (sqlite only)',
                name: 'url',
                type: 'string',
                placeholder: '127.0.0.1:5432/chinook'
            },
            {
                label: 'Include Tables',
                name: 'includesTables',
                type: 'string',
                description: 'Tables to include for queries, separated by comma. Can only use Include Tables or Ignore Tables',
                placeholder: 'table1, table2',
                additionalParams: true,
                optional: true
            },
            {
                label: 'Ignore Tables',
                name: 'ignoreTables',
                type: 'string',
                description: 'Tables to ignore for queries, separated by comma. Can only use Ignore Tables or Include Tables',
                placeholder: 'table1, table2',
                additionalParams: true,
                optional: true
            },
            {
                label: "Sample table's rows info",
                name: 'sampleRowsInTableInfo',
                type: 'number',
                description: 'Number of sample row for tables to load for info.',
                placeholder: '3',
                additionalParams: true,
                optional: true
            },
            {
                label: 'Top Keys',
                name: 'topK',
                type: 'number',
                description:
                    'If you are querying for several rows of a table you can select the maximum number of results you want to get by using the "top_k" parameter (default is 10). This is useful for avoiding query results that exceed the prompt max length or consume tokens unnecessarily.',
                placeholder: '10',
                additionalParams: true,
                optional: true
            },
            {
                label: 'Custom Prompt',
                name: 'customPrompt',
                type: 'string',
                description:
                    'You can provide custom prompt to the chain. This will override the existing default prompt used. See <a target="_blank" href="https://python.langchain.com/docs/integrations/tools/sqlite#customize-prompt">guide</a>',
                warning:
                    'Prompt must include 3 input variables: {input}, {dialect}, {table_info}. You can refer to official guide from description above',
                rows: 4,
                placeholder: DEFAULT_SQL_DATABASE_PROMPT.template + DEFAULT_SQL_DATABASE_PROMPT.templateFormat,
                additionalParams: true,
                optional: true
            },
            {
                label: 'Input Moderation',
                description: 'Detect text that could generate harmful output and prevent it from being sent to the language model',
                name: 'inputModeration',
                type: 'Moderation',
                optional: true,
                list: true
            }
        ]
    }

    async init(nodeData: INodeData): Promise<any> {
        const databaseType = nodeData.inputs?.database as DatabaseType
        const model = nodeData.inputs?.model as BaseLanguageModel
        const url = nodeData.inputs?.url as string
        const includesTables = nodeData.inputs?.includesTables
        const splittedIncludesTables = includesTables == '' ? undefined : includesTables?.split(',')
        const ignoreTables = nodeData.inputs?.ignoreTables
        const splittedIgnoreTables = ignoreTables == '' ? undefined : ignoreTables?.split(',')
        const sampleRowsInTableInfo = nodeData.inputs?.sampleRowsInTableInfo as number
        const topK = nodeData.inputs?.topK as number
        const customPrompt = nodeData.inputs?.customPrompt as string

        const chain = await getSQLDBChain(
            databaseType,
            url,
            model,
            splittedIncludesTables,
            splittedIgnoreTables,
            sampleRowsInTableInfo,
            topK,
            customPrompt
        )
        return chain
    }

    async run(nodeData: INodeData, input: string, options: ICommonObject): Promise<string | object> {
        const databaseType = nodeData.inputs?.database as DatabaseType
        const model = nodeData.inputs?.model as BaseLanguageModel
        const url = nodeData.inputs?.url as string
        const includesTables = nodeData.inputs?.includesTables
        const splittedIncludesTables = includesTables == '' ? undefined : includesTables?.split(',')
        const ignoreTables = nodeData.inputs?.ignoreTables
        const splittedIgnoreTables = ignoreTables == '' ? undefined : ignoreTables?.split(',')
        const sampleRowsInTableInfo = nodeData.inputs?.sampleRowsInTableInfo as number
        const topK = nodeData.inputs?.topK as number
        const customPrompt = nodeData.inputs?.customPrompt as string
        const moderations = nodeData.inputs?.inputModeration as Moderation[]

        const shouldStreamResponse = options.shouldStreamResponse
        const sseStreamer: IServerSideEventStreamer = options.sseStreamer as IServerSideEventStreamer
        const chatId = options.chatId

        if (moderations && moderations.length > 0) {
            try {
                // Use the output of the moderation chain as input for the Sql Database Chain
                input = await checkInputs(moderations, input)
            } catch (e) {
                await new Promise((resolve) => setTimeout(resolve, 500))
                if (shouldStreamResponse) {
                    streamResponse(sseStreamer, chatId, e.message)
                }
                return formatResponse(e.message)
            }
        }

        const chain = await getSQLDBChain(
            databaseType,
            url,
            model,
            splittedIncludesTables,
            splittedIgnoreTables,
            sampleRowsInTableInfo,
            topK,
            customPrompt
        )
        const loggerHandler = new ConsoleCallbackHandler(options.logger)
        const callbacks = await additionalCallbacks(nodeData, options)

        if (shouldStreamResponse) {
            const handler = new CustomChainHandler(sseStreamer, chatId, 2)

            const res = await chain.run(input, [loggerHandler, handler, ...callbacks])
            return res
        } else {
            const res = await chain.run(input, [loggerHandler, ...callbacks])
            return res
        }
    }
}

const getSQLDBChain = async (
    databaseType: DatabaseType,
    url: string,
    llm: BaseLanguageModel,
    includesTables?: string[],
    ignoreTables?: string[],
    sampleRowsInTableInfo?: number,
    topK?: number,
    customPrompt?: string
) => {
    const datasource = new DataSource(
        databaseType === 'sqlite'
            ? {
                  type: databaseType,
                  database: url,
                  flags: SQLITE_OPEN_READONLY
              }
            : ({
                  type: databaseType,
                  url: url
              } as DataSourceOptions)
    )

    const db = await SqlDatabase.fromDataSourceParams({
        appDataSource: datasource,
        includesTables: includesTables,
        ignoreTables: ignoreTables,
        sampleRowsInTableInfo: sampleRowsInTableInfo
    })

    const obj: SqlDatabaseChainInput = {
        llm,
        database: db,
        verbose: process.env.DEBUG === 'true',
        topK: topK
    }

    if (customPrompt) {
        customPrompt = transformBracesWithColon(customPrompt)
        const options: PromptTemplateInput = {
            template: customPrompt,
            inputVariables: getInputVariables(customPrompt)
        }
        obj.prompt = new PromptTemplate(options)
    }

    const chain = new ReadOnlySqlDatabaseChain(obj)
    return chain
}

const getAllowedTables = (database: SqlDatabase): string[] => {
    let tables = database.allTables.map((table) => table.tableName)
    if (database.includesTables.length > 0) tables = tables.filter((table) => database.includesTables.includes(table))
    if (database.ignoreTables.length > 0) tables = tables.filter((table) => !database.ignoreTables.includes(table))
    return tables
}

const getDefaultSchema = (databaseType: DatabaseType, options: DataSourceOptions): string | undefined => {
    const { schema, database } = options as { schema?: string; database?: string }
    switch (databaseType) {
        case 'sqlite':
            return 'main'
        case 'postgres':
            return schema ?? 'public'
        case 'mssql':
            return schema ?? 'dbo'
        case 'mysql':
            return database
    }
}

const runReadOnlyQuery = async (dataSource: DataSource, sql: string): Promise<any> => {
    // sqlite connections are opened with SQLITE_OPEN_READONLY in getSQLDBChain.
    if (dataSource.options.type === 'sqlite') return dataSource.query(sql)

    const queryRunner = dataSource.createQueryRunner()
    try {
        await queryRunner.connect()
        // MySQL applies SET TRANSACTION to the next transaction; Postgres to the current one.
        if (dataSource.options.type === 'mysql') await queryRunner.query('SET TRANSACTION READ ONLY')
        await queryRunner.startTransaction()
        if (dataSource.options.type === 'postgres') await queryRunner.query('SET TRANSACTION READ ONLY')
        return await queryRunner.query(sql)
    } finally {
        try {
            if (queryRunner.isTransactionActive) await queryRunner.rollbackTransaction()
        } finally {
            await queryRunner.release()
        }
    }
}

/**
 * Generates the SQL statement once, rejects it unless it is a single read-only SELECT
 * over the tables shown to the model, and runs exactly that statement without allowing
 * writes.
 */
class ReadOnlySqlDatabaseChain extends SqlDatabaseChain {
    async _call(values: ChainValues, runManager?: CallbackManagerForChainRun): Promise<ChainValues> {
        const llmChain = new LLMChain({
            prompt: this.prompt,
            llm: this.llm,
            outputKey: this.outputKey,
            memory: this.memory
        })
        if (!(this.inputKey in values)) {
            throw new Error(`Question key ${this.inputKey} not found.`)
        }

        const databaseType = this.database.appDataSourceOptions.type as DatabaseType
        if (!DATABASE_TYPES.includes(databaseType)) {
            throw new Error(`Unsupported database type: ${databaseType}`)
        }

        let allowedTables = getAllowedTables(this.database)
        const requestedTables = (values.table_names_to_use as string[] | undefined)?.filter((table) => allowedTables.includes(table))
        if (requestedTables && requestedTables.length > 0) allowedTables = requestedTables

        const question = values[this.inputKey]
        let inputText = `${question}\nSQLQuery:`
        const tableInfo = await this.database.getTableInfo(requestedTables)
        const llmInputs = {
            input: inputText,
            top_k: this.topK,
            dialect: databaseType,
            table_info: tableInfo,
            stop: ['\nSQLResult:']
        }
        await (this as any).verifyNumberOfTokens(inputText, tableInfo)
        const sqlCommand: string = await llmChain.predict(llmInputs, runManager?.getChild('sql_generation'))

        assertReadOnlySelect(sqlCommand, {
            dialect: databaseType,
            allowedTables,
            defaultSchema: getDefaultSchema(databaseType, this.database.appDataSourceOptions)
        })

        let queryResult: any = ''
        try {
            queryResult = await runReadOnlyQuery(this.database.appDataSource, sqlCommand)
        } catch (error) {
            console.error(error)
        }

        let finalResult: ChainValues
        if (this.returnDirect) {
            finalResult = { [this.outputKey]: queryResult }
        } else {
            inputText += `${sqlCommand}\nSQLResult: ${JSON.stringify(queryResult)}\nAnswer:`
            llmInputs.input = inputText
            finalResult = {
                [this.outputKey]: await llmChain.predict(llmInputs, runManager?.getChild('result_generation'))
            }
        }
        if (this.sqlOutputKey != null) {
            finalResult[this.sqlOutputKey] = sqlCommand
        }
        return finalResult
    }
}

module.exports = { nodeClass: SqlDatabaseChain_Chains }

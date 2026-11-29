export type SqlGuardDialect = 'sqlite' | 'postgres' | 'mssql' | 'mysql'

export interface SqlGuardOptions {
    dialect: SqlGuardDialect
    allowedTables: string[]
    defaultSchema?: string
}

export class UnsafeSqlError extends Error {
    constructor(reason: string) {
        super(`Generated SQL query was rejected: ${reason}. Only a single read-only SELECT on the configured tables is allowed.`)
        this.name = 'UnsafeSqlError'
    }
}

type Token =
    | { kind: 'word'; value: string; upper: string }
    | { kind: 'quoted'; value: string }
    | { kind: 'string' }
    | { kind: 'number' }
    | { kind: 'punct'; value: string }

const FORBIDDEN_KEYWORDS = new Set([
    'INSERT',
    'UPDATE',
    'DELETE',
    'MERGE',
    'UPSERT',
    'INTO',
    'DROP',
    'CREATE',
    'ALTER',
    'TRUNCATE',
    'GRANT',
    'REVOKE',
    'ATTACH',
    'DETACH',
    'PRAGMA',
    'VACUUM',
    'EXEC',
    'EXECUTE',
    'CALL',
    'COPY',
    'LOCK',
    'OUTFILE',
    'DUMPFILE'
])

// Functions that run SQL text, touch files or other connections, or change server/session state.
const FORBIDDEN_FUNCTIONS = new Set([
    'load_extension',
    'readfile',
    'writefile',
    'edit',
    'fts3_tokenizer',
    'ts_stat',
    'pg_terminate_backend',
    'pg_cancel_backend',
    'pg_reload_conf',
    'pg_rotate_logfile',
    'pg_sleep',
    'pg_sleep_for',
    'pg_sleep_until',
    'set_config',
    'nextval',
    'setval',
    'load_file',
    'sleep',
    'benchmark',
    'get_lock',
    'release_lock',
    'release_all_locks',
    'sys_exec',
    'sys_eval',
    'master_pos_wait',
    'source_pos_wait',
    'openrowset',
    'openquery',
    'opendatasource',
    'openxml'
])

const FORBIDDEN_FUNCTION_PREFIXES = [
    'query_to_xml',
    'cursor_to_xml',
    'table_to_xml',
    'schema_to_xml',
    'database_to_xml',
    'crosstab',
    'dblink',
    'lo_',
    'pg_read_',
    'pg_ls_',
    'pg_stat_file',
    'pg_file_',
    'pg_advisory',
    'pg_try_advisory',
    'xp_',
    'sp_'
]

// Keywords that end a FROM clause at the current nesting level. Each must be reserved in
// the dialect: a word the database accepts as a table alias would end the clause early
// and hide the tables that follow it.
const fromClauseEnd = (dialect: SqlGuardDialect): Set<string> => {
    const words = ['WHERE', 'GROUP', 'HAVING', 'ORDER', 'UNION']
    if (dialect !== 'mssql') words.push('LIMIT')
    if (dialect !== 'mysql') words.push('INTERSECT', 'EXCEPT')
    return new Set(words)
}

const JOIN_KEYWORDS = new Set(['JOIN', 'STRAIGHT_JOIN', 'APPLY'])

// Functions whose arguments use FROM as a separator rather than a table clause.
const FROM_ARGUMENT_FUNCTIONS = new Set(['EXTRACT', 'SUBSTRING', 'TRIM', 'OVERLAY'])

const isAsciiWhitespace = (ch: string) => ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r'
const isWordStart = (ch: string) => /[A-Za-z_]/.test(ch)
const isWordChar = (ch: string | undefined) => ch !== undefined && /[A-Za-z0-9_]/.test(ch)
const asciiLower = (value: string) => value.replace(/[A-Z]/g, (c) => c.toLowerCase())

const readQuoted = (sql: string, start: number, close: string, doubledEscape: boolean): { value: string; end: number } => {
    let value = ''
    let i = start + 1
    while (i < sql.length) {
        const ch = sql[i]
        if (ch === '\\') throw new UnsafeSqlError('backslashes inside quoted text are not allowed')
        if (ch === close) {
            if (doubledEscape && sql[i + 1] === close) {
                value += close
                i += 2
                continue
            }
            return { value, end: i + 1 }
        }
        value += ch
        i += 1
    }
    throw new UnsafeSqlError('unterminated quoted text')
}

const tokenize = (sql: string, dialect: SqlGuardDialect): Token[] => {
    if (/\r(?!\n)/.test(sql)) throw new UnsafeSqlError('carriage returns must be followed by a newline')

    const tokens: Token[] = []
    let i = 0
    while (i < sql.length) {
        const ch = sql[i]
        const next = sql[i + 1]

        if (isAsciiWhitespace(ch)) {
            i += 1
            continue
        }

        const isLineComment =
            (ch === '-' && next === '-' && (dialect !== 'mysql' || i + 2 >= sql.length || sql.charCodeAt(i + 2) <= 0x20)) ||
            (ch === '#' && dialect === 'mysql')
        if (isLineComment) {
            const end = sql.indexOf('\n', i)
            const comment = sql.slice(i, end < 0 ? sql.length : end)
            if (/[^\x20-\x7e\t\r]/.test(comment)) throw new UnsafeSqlError('comments may only contain plain ASCII text')
            i = end < 0 ? sql.length : end + 1
            continue
        }

        if (ch === '/' && next === '*') {
            const end = sql.indexOf('*/', i + 2)
            if (end < 0) throw new UnsafeSqlError('unterminated comment')
            const body = sql.slice(i + 2, end)
            if (body.includes('/*')) throw new UnsafeSqlError('nested comments are not allowed')
            if (dialect === 'mysql' && /^(!|M!|\+)/.test(body)) throw new UnsafeSqlError('executable comments are not allowed')
            if (/[^\x20-\x7e\t\r\n]/.test(body)) throw new UnsafeSqlError('comments may only contain plain ASCII text')
            i = end + 2
            continue
        }

        if (ch === "'") {
            const { end } = readQuoted(sql, i, "'", true)
            tokens.push({ kind: 'string' })
            i = end
            continue
        }

        if (ch === '"' || ch === '`') {
            const { value, end } = readQuoted(sql, i, ch, true)
            tokens.push({ kind: 'quoted', value })
            i = end
            continue
        }

        if (ch === '[' && (dialect === 'mssql' || dialect === 'sqlite')) {
            const { value, end } = readQuoted(sql, i, ']', dialect === 'mssql')
            tokens.push({ kind: 'quoted', value })
            i = end
            continue
        }

        if (/[0-9]/.test(ch)) {
            const match = /^(0[xX][0-9a-fA-F]+|[0-9]+(\.[0-9]*)?([eE][+-]?[0-9]+)?)/.exec(sql.slice(i))
            const end = i + (match ? match[0].length : 1)
            if (isWordChar(sql[end]) || sql[end] === '$') throw new UnsafeSqlError('malformed number')
            tokens.push({ kind: 'number' })
            i = end
            continue
        }

        if (isWordStart(ch)) {
            let end = i + 1
            while (isWordChar(sql[end])) end += 1
            const value = sql.slice(i, end)
            tokens.push({ kind: 'word', value, upper: value.toUpperCase() })
            i = end
            continue
        }

        if ('$\\@#'.includes(ch) || ch.charCodeAt(0) > 0x7e || ch.charCodeAt(0) < 0x20) {
            throw new UnsafeSqlError(`unsupported character ${JSON.stringify(ch)}`)
        }

        tokens.push({ kind: 'punct', value: ch })
        i += 1
    }
    return tokens
}

const isPunct = (token: Token | undefined, value: string) => token?.kind === 'punct' && token.value === value
const isWord = (token: Token | undefined, upper: string) => token?.kind === 'word' && token.upper === upper
const isIdentifier = (token: Token | undefined): token is Extract<Token, { kind: 'word' | 'quoted' }> =>
    token?.kind === 'word' || token?.kind === 'quoted'

const matchingParen = (tokens: Token[], open: number): number => {
    let depth = 0
    for (let i = open; i < tokens.length; i += 1) {
        if (isPunct(tokens[i], '(')) depth += 1
        else if (isPunct(tokens[i], ')')) {
            depth -= 1
            if (depth === 0) return i
        }
    }
    throw new UnsafeSqlError('unbalanced parentheses')
}

/**
 * Resolves an identifier token to the name the database looks up. Names are compared
 * exactly unless the dialect is known to fold them the same way for every table.
 */
const resolveIdentifier = (token: Extract<Token, { kind: 'word' | 'quoted' }>, dialect: SqlGuardDialect): string => {
    if (dialect === 'sqlite') return asciiLower(token.value)
    if (dialect === 'postgres' && token.kind === 'word') return asciiLower(token.value)
    return token.value
}

const normalizeName = (name: string, dialect: SqlGuardDialect) => (dialect === 'sqlite' ? asciiLower(name) : name)

const isForbiddenFunction = (name: string) => {
    const lower = name.toLowerCase()
    return FORBIDDEN_FUNCTIONS.has(lower) || FORBIDDEN_FUNCTION_PREFIXES.some((prefix) => lower.startsWith(prefix))
}

/**
 * Collects the common table expressions of a top-level WITH clause together with the
 * token index from which each name refers to the CTE instead of a table.
 */
const collectCtes = (tokens: Token[], dialect: SqlGuardDialect): { visibleFrom: Map<string, number>; mainStart: number } => {
    const visibleFrom = new Map<string, number>()
    let i = 1
    const recursive = isWord(tokens[i], 'RECURSIVE')
    if (recursive) i += 1
    for (;;) {
        const nameToken = tokens[i]
        if (!isIdentifier(nameToken)) throw new UnsafeSqlError('malformed WITH clause')
        const name = resolveIdentifier(nameToken, dialect)
        i += 1
        if (isPunct(tokens[i], '(')) i = matchingParen(tokens, i) + 1
        if (!isWord(tokens[i], 'AS')) throw new UnsafeSqlError('malformed WITH clause')
        i += 1
        if (isWord(tokens[i], 'NOT')) i += 1
        if (isWord(tokens[i], 'MATERIALIZED')) i += 1
        if (!isPunct(tokens[i], '(')) throw new UnsafeSqlError('malformed WITH clause')
        const bodyEnd = matchingParen(tokens, i)
        if (visibleFrom.has(name)) throw new UnsafeSqlError('duplicate WITH clause name')
        visibleFrom.set(name, recursive ? i : bodyEnd)
        i = bodyEnd + 1
        if (isPunct(tokens[i], ',')) {
            i += 1
            continue
        }
        return { visibleFrom, mainStart: i }
    }
}

const looksLikeCte = (tokens: Token[], withIndex: number): boolean => {
    let i = withIndex + 1
    if (isWord(tokens[i], 'RECURSIVE')) return true
    if (!isIdentifier(tokens[i])) return false
    i += 1
    if (isPunct(tokens[i], '(')) return true
    return isWord(tokens[i], 'AS')
}

type Frame = { inFrom: boolean; fromArguments: boolean }

/**
 * Throws UnsafeSqlError unless `sql` is a single read-only SELECT statement whose
 * table references are all in `allowedTables`.
 */
export const assertReadOnlySelect = (sql: string, options: SqlGuardOptions): void => {
    if (typeof sql !== 'string') throw new UnsafeSqlError('the query is not text')
    const { dialect } = options
    const allowed = new Set(options.allowedTables.map((table) => normalizeName(table, dialect)))
    const defaultSchema = options.defaultSchema === undefined ? undefined : normalizeName(options.defaultSchema, dialect)

    const tokens = tokenize(sql, dialect)
    while (tokens.length > 0 && isPunct(tokens[tokens.length - 1], ';')) tokens.pop()
    if (tokens.length === 0) throw new UnsafeSqlError('the query is empty')
    if (tokens.some((token) => isPunct(token, ';'))) throw new UnsafeSqlError('only one statement is allowed')

    for (let i = 0; i < tokens.length; i += 1) {
        const token = tokens[i]
        if (token.kind === 'word' && FORBIDDEN_KEYWORDS.has(token.upper)) {
            throw new UnsafeSqlError(`${token.upper} is not allowed`)
        }
        if (isIdentifier(token) && isPunct(tokens[i + 1], '(') && isForbiddenFunction(token.value)) {
            throw new UnsafeSqlError(`function ${token.value} is not allowed`)
        }
    }

    let ctes = new Map<string, number>()
    if (isWord(tokens[0], 'WITH')) {
        const { visibleFrom, mainStart } = collectCtes(tokens, dialect)
        ctes = visibleFrom
        if (!isWord(tokens[mainStart], 'SELECT') && !isPunct(tokens[mainStart], '(')) {
            throw new UnsafeSqlError('the statement after WITH must be a SELECT')
        }
    } else if (!isWord(tokens[0], 'SELECT') && !isPunct(tokens[0], '(')) {
        throw new UnsafeSqlError('the statement must be a SELECT')
    }

    const checkRelation = (start: number): number => {
        const parts: Array<Extract<Token, { kind: 'word' | 'quoted' }>> = []
        let i = start
        for (;;) {
            const part = tokens[i]
            if (!isIdentifier(part)) throw new UnsafeSqlError('unsupported table reference')
            parts.push(part)
            i += 1
            if (!isPunct(tokens[i], '.')) break
            i += 1
        }
        if (isPunct(tokens[i], '(')) throw new UnsafeSqlError('table functions are not allowed')
        if (parts.length > 2) throw new UnsafeSqlError('cross-database table references are not allowed')
        const name = resolveIdentifier(parts[parts.length - 1], dialect)
        if (parts.length === 2) {
            if (defaultSchema === undefined || resolveIdentifier(parts[0], dialect) !== defaultSchema) {
                throw new UnsafeSqlError('tables outside the configured schema are not allowed')
            }
        } else {
            const cteVisibleFrom = ctes.get(name)
            if (cteVisibleFrom !== undefined && start > cteVisibleFrom) return i
        }
        if (!allowed.has(name)) throw new UnsafeSqlError(`table ${name} is not available to this chain`)
        return i
    }

    const clauseEnd = fromClauseEnd(dialect)
    const frames: Frame[] = [{ inFrom: false, fromArguments: false }]
    let expectRelation = false
    let i = 0
    while (i < tokens.length) {
        const token = tokens[i]
        const frame = frames[frames.length - 1]

        if (expectRelation) {
            expectRelation = false
            if (isPunct(token, '(')) {
                // A parenthesized FROM item is either a subquery or a nested list of tables.
                const first = tokens[i + 1]
                const subquery = isWord(first, 'SELECT') || isWord(first, 'VALUES') || isWord(first, 'WITH')
                frames.push({ inFrom: !subquery, fromArguments: false })
                expectRelation = !subquery
                i += 1
                continue
            }
            i = checkRelation(i)
            continue
        }

        if (token.kind === 'punct') {
            if (token.value === '(') {
                const previous = tokens[i - 1]
                const fromArguments = previous?.kind === 'word' && FROM_ARGUMENT_FUNCTIONS.has(previous.upper)
                frames.push({ inFrom: false, fromArguments })
            } else if (token.value === ')') {
                frames.pop()
                if (frames.length === 0) throw new UnsafeSqlError('unbalanced parentheses')
            } else if (token.value === ',' && frame.inFrom) {
                expectRelation = true
            }
            i += 1
            continue
        }

        if (token.kind === 'word') {
            const word = token.upper
            if (word === 'WITH' && i > 0 && looksLikeCte(tokens, i)) {
                throw new UnsafeSqlError('WITH is only allowed at the start of the query')
            }
            if (word === 'SELECT') {
                if (frame.fromArguments) throw new UnsafeSqlError('unsupported subquery')
                frame.inFrom = false
            } else if (word === 'FROM') {
                const previous = tokens[i - 1]
                const beforePrevious = tokens[i - 2]
                const distinctFrom = isWord(previous, 'DISTINCT') && (isWord(beforePrevious, 'IS') || isWord(beforePrevious, 'NOT'))
                if (!frame.fromArguments && !distinctFrom) {
                    frame.inFrom = true
                    expectRelation = true
                }
            } else if (JOIN_KEYWORDS.has(word) || word === 'TABLE') {
                frame.inFrom = true
                expectRelation = true
            } else if (word === 'IN' && dialect === 'sqlite' && isIdentifier(tokens[i + 1])) {
                expectRelation = true
            } else if (clauseEnd.has(word)) {
                const forHint = (word === 'ORDER' || word === 'GROUP') && isWord(tokens[i - 1], 'FOR')
                if (!forHint) frame.inFrom = false
            }
        }
        i += 1
    }

    if (expectRelation) throw new UnsafeSqlError('incomplete table reference')
    if (frames.length !== 1) throw new UnsafeSqlError('unbalanced parentheses')
}

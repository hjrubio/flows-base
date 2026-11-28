/**
 * Spec for the per-chatflow rate limiter on public prediction and vector upsert.
 *
 * The limiter is chosen with the raw chatflow id from the URL. Postgres stores
 * that id as uuid and MySQL stores it as a case-insensitive varchar, so a
 * different mix of upper and lower case still loads the same chatflow and runs
 * the flow. These tests fail while that is true. They pass when every casing of
 * one chatflow shares a single limit, or when a non-canonical id is rejected,
 * and the flow does not start on the rejected request.
 *
 * Requires a local Postgres (default) or MySQL with a passwordless role
 * `flowisetest` that can create the schema. Override with DATABASE_* env vars.
 *
 *   DATABASE_TYPE=postgres pnpm exec ts-node test/rate-limit-case-variant.test.ts
 *   DATABASE_TYPE=mysql pnpm exec ts-node test/rate-limit-case-variant.test.ts
 */
import assert from 'assert/strict'
import http from 'http'
import fs from 'fs'
import path from 'path'
import { Request } from 'express'
import { ChatFlow } from '../src/database/entities/ChatFlow'

type Hit = { requestedId: string; foundId: string | null }

type ResponseBody = { status: number; text: string }

const databaseType = process.env.DATABASE_TYPE || 'postgres'

function configureEnvironment(): void {
    process.env.DATABASE_TYPE = databaseType
    process.env.DATABASE_HOST = process.env.DATABASE_HOST || '127.0.0.1'
    process.env.DATABASE_PORT = process.env.DATABASE_PORT || (databaseType === 'mysql' ? '3306' : '5432')
    process.env.DATABASE_USER = process.env.DATABASE_USER || 'flowisetest'
    process.env.DATABASE_PASSWORD = process.env.DATABASE_PASSWORD ?? ''
    process.env.DATABASE_NAME = process.env.DATABASE_NAME || 'flowise_rate_limit_test'
    process.env.PORT = process.env.PORT || (databaseType === 'mysql' ? '3872' : '3871')
    process.env.APIKEY_STORAGE_TYPE = 'db'
    process.env.DISABLE_FLOWISE_TELEMETRY = 'true'
    process.env.FLOWISE_SECRETKEY_OVERWRITE = 'placeholder-not-a-secret'
    delete process.env.MODE
}

function caseVariants(id: string): string[] {
    const upper = id.toUpperCase()
    const mixed = id.slice(0, 14).toUpperCase() + id.slice(14)
    const firstLetter = id[0].toUpperCase() + id.slice(1)
    return [...new Set([upper, mixed, firstLetter])].filter((variant) => variant !== id)
}

function postJson(port: number, pathname: string, body: unknown): Promise<ResponseBody> {
    const payload = Buffer.from(JSON.stringify(body))
    return new Promise((resolve, reject) => {
        const req = http.request(
            {
                hostname: '127.0.0.1',
                port,
                path: pathname,
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'Content-Length': payload.length
                }
            },
            (res) => {
                const chunks: Buffer[] = []
                res.on('data', (chunk) => chunks.push(chunk))
                res.on('end', () => {
                    resolve({ status: res.statusCode || 0, text: Buffer.concat(chunks).toString('utf8') })
                })
            }
        )
        req.on('error', reject)
        req.setTimeout(20000, () => req.destroy(new Error(`timeout POST ${pathname}`)))
        req.write(payload)
        req.end()
    })
}

async function main(): Promise<void> {
    if (databaseType !== 'postgres' && databaseType !== 'mysql') {
        throw new Error(`DATABASE_TYPE must be postgres or mysql, got ${databaseType}`)
    }
    configureEnvironment()

    const componentsRoot = path.resolve(__dirname, '../../components')
    fs.mkdirSync(path.join(componentsRoot, 'dist', 'nodes'), { recursive: true })
    fs.mkdirSync(path.join(componentsRoot, 'dist', 'credentials'), { recursive: true })

    const { start, getInstance } = await import('../src/index')
    const { RateLimiterManager } = await import('../src/utils/rateLimit')
    const predictionsServices = (await import('../src/services/predictions')).default
    const vectorsService = (await import('../src/services/vectors')).default

    await start()
    const running = getInstance()
    if (!running || !running.AppDataSource.isInitialized || !running.telemetry || !running.nodesPool) {
        throw new Error('Server did not finish database initialization')
    }
    const app = running

    const port = parseInt(process.env.PORT || '3871', 10)
    const repo = app.AppDataSource.getRepository(ChatFlow)

    async function createLimitedChatflow(id: string, limitMax: number): Promise<ChatFlow> {
        await repo.delete({ id })
        const row = repo.create({
            id,
            name: `rate-limit-${id.slice(0, 8)}`,
            flowData: JSON.stringify({
                nodes: [
                    {
                        id: 'node-1',
                        data: {
                            id: 'node-1',
                            name: 'bufferMemory',
                            label: 'Buffer Memory',
                            category: 'Memory',
                            outputs: { output: 'EndingNode' }
                        }
                    }
                ],
                edges: []
            }),
            deployed: true,
            isPublic: true,
            apiConfig: JSON.stringify({
                rateLimit: {
                    status: true,
                    limitDuration: 60,
                    limitMax,
                    limitMsg: 'Too many requests'
                }
            }),
            createdDate: new Date(),
            updatedDate: new Date()
        })
        await repo.save(row)
        const stored = await repo.findOneBy({ id })
        if (!stored) throw new Error(`failed to reload chatflow ${id}`)
        await RateLimiterManager.getInstance().updateRateLimiter(stored)
        return stored
    }

    async function assertDatabaseResolvesCaseVariant(stored: ChatFlow): Promise<void> {
        const variant = stored.id.toUpperCase()
        assert.notEqual(variant, stored.id, 'fixture id must contain letters so the case can change')
        const matched = await repo.findOneBy({ id: variant })
        assert.equal(
            matched?.id,
            stored.id,
            `${databaseType} did not resolve ${variant} to stored chatflow ${stored.id}`
        )
    }

    async function withPredictionHits<T>(fn: (hits: Hit[]) => Promise<T>): Promise<T> {
        const hits: Hit[] = []
        const original = predictionsServices.buildChatflow.bind(predictionsServices)
        predictionsServices.buildChatflow = async (req: Request) => {
            const found = await app.AppDataSource.getRepository(ChatFlow).findOneBy({ id: req.params.id })
            hits.push({ requestedId: String(req.params.id), foundId: found?.id ?? null })
            return original(req)
        }
        try {
            return await fn(hits)
        } finally {
            predictionsServices.buildChatflow = original
        }
    }

    async function withUpsertHits<T>(fn: (hits: Hit[]) => Promise<T>): Promise<T> {
        const hits: Hit[] = []
        const original = vectorsService.upsertVectorMiddleware.bind(vectorsService)
        vectorsService.upsertVectorMiddleware = async (req: Request, isInternal?: boolean) => {
            const found = await app.AppDataSource.getRepository(ChatFlow).findOneBy({ id: req.params.id })
            hits.push({ requestedId: String(req.params.id), foundId: found?.id ?? null })
            return original(req, isInternal)
        }
        try {
            return await fn(hits)
        } finally {
            vectorsService.upsertVectorMiddleware = original
        }
    }

    function assertFlowStarted(response: ResponseBody, hit: Hit, canonicalId: string): void {
        assert.equal(hit.foundId, canonicalId, `flow ran for ${hit.foundId}, not the rate-limited chatflow ${canonicalId}`)
        assert.equal(hit.foundId.toLowerCase(), hit.requestedId.toLowerCase())
        assert.notEqual(response.status, 401, response.text)
        assert.equal(response.text.includes('Unauthorized Access'), false, response.text)
        assert.equal(response.text.includes('not found in the database'), false, response.text)
    }

    function assertFlowDidNotStart(response: ResponseBody, hitsBefore: number, hits: Hit[], label: string): void {
        assert.equal(
            hits.length,
            hitsBefore,
            `${label}: flow started ${hits.length - hitsBefore} extra time(s) for ${hits
                .slice(hitsBefore)
                .map((hit) => hit.requestedId)
                .join(', ')}; status=${response.status} body=${response.text}`
        )
        assert.ok(
            response.status === 429 || response.status === 400,
            `${label}: expected the request to be rate limited or rejected, got ${response.status} ${response.text}`
        )
    }

    async function exerciseRoute(
        label: string,
        routeFor: (id: string) => string,
        run: <T>(fn: (hits: Hit[]) => Promise<T>) => Promise<T>
    ): Promise<void> {
        const canonicalFixture = label.includes('vector')
            ? 'e0eebc99-9c0b-4ef8-bb6d-6bb9bd380a44'
            : 'c0eebc99-9c0b-4ef8-bb6d-6bb9bd380a22'
        const sharedFixture = label.includes('vector')
            ? 'f0eebc99-9c0b-4ef8-bb6d-6bb9bd380a55'
            : 'd0eebc99-9c0b-4ef8-bb6d-6bb9bd380a33'
        const controlFixture = label.includes('vector')
            ? 'a1eebc99-9c0b-4ef8-bb6d-6bb9bd380a66'
            : 'b0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11'

        const control = await createLimitedChatflow(controlFixture, 1)
        await run(async (hits) => {
            const first = await postJson(port, routeFor(control.id), { question: 'hello' })
            assert.equal(hits.length, 1, `${label} control: first canonical request did not run (${first.status} ${first.text})`)
            assertFlowStarted(first, hits[0], control.id)
            const second = await postJson(port, routeFor(control.id), { question: 'hello again' })
            assertFlowDidNotStart(second, 1, hits, `${label} control canonical id`)
        })

        const limited = await createLimitedChatflow(canonicalFixture, 1)
        await assertDatabaseResolvesCaseVariant(limited)
        await run(async (hits) => {
            const allowed = await postJson(port, routeFor(limited.id), { question: 'hello' })
            assert.equal(hits.length, 1, `${label}: canonical request did not run (${allowed.status} ${allowed.text})`)
            assertFlowStarted(allowed, hits[0], limited.id)
            for (const variant of caseVariants(limited.id)) {
                const before = hits.length
                const response = await postJson(port, routeFor(variant), { question: 'hello' })
                assert.equal(response.text.includes('not found in the database'), false, `${label} ${variant}: ${response.text}`)
                assertFlowDidNotStart(response, before, hits, `${label} case variant ${variant}`)
            }
        })

        const shared = await createLimitedChatflow(sharedFixture, 2)
        await assertDatabaseResolvesCaseVariant(shared)
        const variants = caseVariants(shared.id)
        assert.ok(variants.length >= 3, 'need three distinct case variants')
        await run(async (hits) => {
            for (const variant of variants) {
                const before = hits.length
                const response = await postJson(port, routeFor(variant), { question: 'hello' })
                assert.equal(response.text.includes('not found in the database'), false, `${label} ${variant}: ${response.text}`)
                if (hits.length > before) {
                    assertFlowStarted(response, hits[hits.length - 1], shared.id)
                    assert.ok(
                        hits.length <= 2,
                        `${label}: ${hits.length} flows ran for case variants of one chatflow limited to 2 (${hits
                            .map((hit) => hit.requestedId)
                            .join(', ')})`
                    )
                } else {
                    assertFlowDidNotStart(response, before, hits, `${label} shared bucket ${variant}`)
                }
            }
            assert.ok(hits.length <= 2, `${label}: case variants ran ${hits.length} flows, limit is 2`)
        })
    }

    console.log(`rate-limit case-variant tests against ${databaseType}`)
    await exerciseRoute('prediction', (id) => `/api/v1/prediction/${id}`, withPredictionHits)
    await exerciseRoute('vector upsert', (id) => `/api/v1/vector/upsert/${id}`, withUpsertHits)
    console.log(`rate-limit case-variant tests passed on ${databaseType}`)
    process.exit(0)
}

main().catch((error) => {
    console.error(error)
    process.exit(1)
})

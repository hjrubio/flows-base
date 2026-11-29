'use strict'

/**
 * Boots the real server (auth middleware, router, controller, service, sqlite)
 * and inserts chatflows. Speaks only through HARNESS_READY_FILE and
 * HARNESS_RESULT_FILE so generated key material is never written to stdout.
 */

const fs = require('fs')

function chatbotConfig(title, marker) {
    const source = `return ${JSON.stringify(marker)};`
    return JSON.stringify({
        title,
        postProcessing: {
            enabled: true,
            customFunction: JSON.stringify(source)
        }
    })
}

function signature(row) {
    return JSON.stringify({
        id: row.id,
        name: row.name,
        flowData: row.flowData,
        deployed: row.deployed ?? null,
        isPublic: row.isPublic ?? null,
        chatbotConfig: row.chatbotConfig ?? null
    })
}

async function main() {
    const { start, getInstance } = require('../../dist/index')
    const { ChatFlow } = require('../../dist/database/entities/ChatFlow')

    await start()
    const app = getInstance()
    if (!app || !app.AppDataSource || !app.AppDataSource.isInitialized || !app.nodesPool || !app.telemetry) {
        throw new Error('server did not finish initialization')
    }

    const repo = app.AppDataSource.getRepository(ChatFlow)
    const flowData = JSON.stringify({ nodes: [], edges: [] })

    const unpublished = await repo.save(
        repo.create({
            name: 'unpublished-chatflow',
            flowData,
            isPublic: false,
            chatbotConfig: chatbotConfig('THEME_UNPUBLISHED', 'FN_SRC_UNPUBLISHED')
        })
    )
    const neverPublished = await repo.save(
        repo.create({
            name: 'never-published-chatflow',
            flowData,
            chatbotConfig: chatbotConfig('THEME_NEVER', 'FN_SRC_NEVER')
        })
    )
    const published = await repo.save(
        repo.create({
            name: 'published-chatflow',
            flowData,
            isPublic: true,
            chatbotConfig: chatbotConfig('THEME_PUBLISHED', 'FN_SRC_PUBLISHED')
        })
    )
    const otherPublished = await repo.save(
        repo.create({
            name: 'other-published-chatflow',
            flowData,
            isPublic: true,
            chatbotConfig: chatbotConfig('THEME_OTHER', 'FN_SRC_OTHER')
        })
    )

    const reloadedUnpublished = await repo.findOneBy({ id: unpublished.id })
    const reloadedNever = await repo.findOneBy({ id: neverPublished.id })
    if (!reloadedUnpublished || reloadedUnpublished.isPublic !== false) {
        throw new Error('setup failed to persist isPublic=false')
    }
    if (!reloadedNever || reloadedNever.isPublic) {
        throw new Error('setup failed to persist an unpublished null isPublic')
    }

    const rows = [unpublished, neverPublished, published, otherPublished]
    const originals = new Map()
    for (const row of rows) {
        const stored = await repo.findOneBy({ id: row.id })
        originals.set(row.id, signature(stored))
    }

    fs.writeFileSync(
        process.env.HARNESS_READY_FILE,
        JSON.stringify({
            port: Number(process.env.PORT),
            ids: {
                unpublished: unpublished.id,
                neverPublished: neverPublished.id,
                published: published.id,
                otherPublished: otherPublished.id
            },
            flags: {
                unpublished: reloadedUnpublished.isPublic,
                neverPublished: reloadedNever.isPublic ?? null
            }
        })
    )

    const shutdown = async () => {
        let mutated = false
        for (const [id, expected] of originals) {
            const stored = await repo.findOneBy({ id })
            if (!stored || signature(stored) !== expected) mutated = true
        }
        fs.writeFileSync(process.env.HARNESS_RESULT_FILE, JSON.stringify({ mutated }))
        process.exit(0)
    }
    process.on('SIGTERM', () => {
        shutdown().catch(() => {
            fs.writeFileSync(process.env.HARNESS_RESULT_FILE, JSON.stringify({ mutated: true }))
            process.exit(1)
        })
    })
}

main().catch((error) => {
    const message = error && error.message ? error.message : 'harness failed'
    if (process.env.HARNESS_READY_FILE) {
        fs.writeFileSync(process.env.HARNESS_READY_FILE, JSON.stringify({ error: message }))
    }
    process.exit(1)
})

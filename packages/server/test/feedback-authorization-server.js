/**
 * Boots the compiled Flowise server and seeds feedback rows.
 * Spawned by feedback-authorization.test.ts. Not a test itself.
 */
const fs = require('fs')
const path = require('path')
const { randomUUID } = require('crypto')

async function main() {
    const componentsPackage = path.resolve(__dirname, '..', '..', 'components')
    fs.mkdirSync(path.join(componentsPackage, 'dist', 'nodes'), { recursive: true })
    fs.mkdirSync(path.join(componentsPackage, 'dist', 'credentials'), { recursive: true })

    const { start, getInstance } = require('../dist/index')
    await start()

    const app = getInstance()
    if (!app || !app.AppDataSource?.isInitialized || !app.nodesPool || !app.telemetry) {
        throw new Error(
            `Flowise server did not finish initializing (app=${Boolean(app)} datasource=${Boolean(
                app?.AppDataSource?.isInitialized
            )} nodesPool=${Boolean(app?.nodesPool)} telemetry=${Boolean(app?.telemetry)})`
        )
    }

    const { ChatFlow } = require('../dist/database/entities/ChatFlow')
    const { ChatMessageFeedback } = require('../dist/database/entities/ChatMessageFeedback')

    const chatFlowRepo = app.AppDataSource.getRepository(ChatFlow)
    const feedbackRepo = app.AppDataSource.getRepository(ChatMessageFeedback)

    const publicChatflow = await chatFlowRepo.save(
        chatFlowRepo.create({
            id: randomUUID(),
            name: 'public-embed-chatflow',
            flowData: '{"nodes":[],"edges":[]}',
            isPublic: true,
            deployed: true
        })
    )
    const privateChatflow = await chatFlowRepo.save(
        chatFlowRepo.create({
            id: randomUUID(),
            name: 'private-chatflow',
            flowData: '{"nodes":[],"edges":[]}',
            isPublic: false,
            deployed: false
        })
    )

    const victim = await feedbackRepo.save(
        feedbackRepo.create({
            id: randomUUID(),
            chatflowid: publicChatflow.id,
            chatId: `victim-chat-${randomUUID()}`,
            messageId: randomUUID(),
            rating: 'THUMBS_UP',
            content: 'victim-private-feedback-comment'
        })
    )
    const otherOnSameFlow = await feedbackRepo.save(
        feedbackRepo.create({
            id: randomUUID(),
            chatflowid: publicChatflow.id,
            chatId: `other-chat-${randomUUID()}`,
            messageId: randomUUID(),
            rating: 'THUMBS_UP',
            content: 'other-user-private-feedback-comment'
        })
    )
    const privateFlowFeedback = await feedbackRepo.save(
        feedbackRepo.create({
            id: randomUUID(),
            chatflowid: privateChatflow.id,
            chatId: `private-flow-chat-${randomUUID()}`,
            messageId: randomUUID(),
            rating: 'THUMBS_DOWN',
            content: 'private-chatflow-feedback-comment'
        })
    )

    const readyPath = process.env.FEEDBACK_AUTHZ_READY_FILE
    if (!readyPath) {
        throw new Error('FEEDBACK_AUTHZ_READY_FILE is not set')
    }
    const ready = {
        port: parseInt(process.env.PORT || '3000', 10),
        databaseFile: path.join(process.env.DATABASE_PATH || '', 'database.sqlite'),
        publicChatflowId: publicChatflow.id,
        privateChatflowId: privateChatflow.id,
        victim: {
            id: victim.id,
            chatId: victim.chatId,
            messageId: victim.messageId,
            rating: victim.rating,
            content: victim.content
        },
        otherOnSameFlow: {
            id: otherOnSameFlow.id,
            chatId: otherOnSameFlow.chatId,
            messageId: otherOnSameFlow.messageId,
            rating: otherOnSameFlow.rating,
            content: otherOnSameFlow.content
        },
        privateFlowFeedback: {
            id: privateFlowFeedback.id,
            chatId: privateFlowFeedback.chatId,
            messageId: privateFlowFeedback.messageId,
            rating: privateFlowFeedback.rating,
            content: privateFlowFeedback.content
        }
    }
    fs.writeFileSync(readyPath, JSON.stringify(ready))
    process.stderr.write('feedback authorization server ready\n')
}

main().catch((error) => {
    process.stderr.write(`feedback authorization server failed: ${error instanceof Error ? error.stack : String(error)}\n`)
    process.exit(1)
})

/**
 * Chat-model stand-in used only by the session-authorization tests.
 * It records every message list the conversation chain submits and returns a
 * fixed reply, so the test can see stored history that reached the model
 * without calling an external model API.
 */
const path = require('path')
const { createRequire } = require('module')

const requireFromComponents = createRequire(path.resolve(__dirname, '../../../components/package.json'))
const { BaseChatModel } = requireFromComponents('@langchain/core/language_models/chat_models')
const { AIMessage } = requireFromComponents('@langchain/core/messages')

const recordedPrompts = []

function resetRecords() {
    recordedPrompts.length = 0
}

function getRecords() {
    return recordedPrompts.map((messages) => messages.map((message) => ({ ...message })))
}

function promptContains(text) {
    return recordedPrompts.some((messages) => messages.some((message) => String(message.content).includes(text)))
}

class RecordingChatModel extends BaseChatModel {
    constructor() {
        super({})
        this.disableStreaming = true
    }

    _llmType() {
        return 'recording-chat-model'
    }

    async _generate(messages) {
        recordedPrompts.push(
            messages.map((message) => ({
                type: typeof message._getType === 'function' ? message._getType() : '',
                content: typeof message.content === 'string' ? message.content : JSON.stringify(message.content)
            }))
        )
        return {
            generations: [
                {
                    text: 'ack',
                    message: new AIMessage('ack')
                }
            ]
        }
    }
}

class RecordingChatModelNode {
    constructor() {
        this.label = 'Recording Chat Model'
        this.name = 'recordingChatModel'
        this.version = 1
        this.type = 'RecordingChatModel'
        this.icon = ''
        this.category = 'Chat Models'
        this.description = 'Test double that records the prompt'
        this.baseClasses = ['RecordingChatModel', 'BaseChatModel']
        this.inputs = []
    }

    async init() {
        return new RecordingChatModel()
    }
}

module.exports = {
    nodeClass: RecordingChatModelNode,
    resetRecords,
    getRecords,
    promptContains
}

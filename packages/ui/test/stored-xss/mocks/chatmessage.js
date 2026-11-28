import { buildScenario } from '../payloads.js'

function fixture() {
    return buildScenario(window.__SCENARIO)
}

const chatmessageApi = {
    getInternalChatmessageFromChatflow: async () => ({ data: fixture().internal }),
    getAllChatmessageFromChatflow: async () => ({ data: fixture().list }),
    getChatmessageFromPK: async () => ({ data: fixture().detail }),
    deleteChatmessage: async () => ({ data: {} }),
    getStoragePath: async () => ({ data: { storagePath: '/tmp/uploads' } }),
    abortMessage: async () => ({ data: {} })
}

export default chatmessageApi

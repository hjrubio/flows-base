const ok = async () => ({ data: null })

const api = {
    getAllChatflows: ok,
    getAllAgentflows: ok,
    getSpecificChatflow: ok,
    getSpecificChatflowFromPublicEndpoint: ok,
    createNewChatflow: ok,
    importChatflows: ok,
    updateChatflow: ok,
    deleteChatflow: ok,
    getIsChatflowStreaming: ok,
    getAllowChatflowUploads: ok,
    sendMessageAndGetPrediction: ok,
    sendMessageAndStreamPrediction: ok,
    upsertVectorStore: ok,
    upsertVectorStoreWithFormData: ok,
    getUpsertHistory: ok,
    deleteUpsertHistory: ok,
    createAttachment: ok,
    addFeedback: ok,
    updateFeedback: ok,
    getLeads: ok,
    addLead: ok
}

export default api

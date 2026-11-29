const { Embeddings } = require('@langchain/core/embeddings')

/**
 * Local Embeddings implementation used as the flow's configured embedding
 * provider. MemoryVectorStore.addDocuments calls embedDocuments and then
 * stores the returned vectors. Calls are recorded so a test can see whether
 * the upsert pipeline reached the provider.
 */
class ProbeEmbeddings extends Embeddings {
    async embedDocuments(texts) {
        const sink = global.__vectorUpsertEmbeddingCalls || (global.__vectorUpsertEmbeddingCalls = [])
        sink.push(texts.slice())
        return texts.map((_, index) => [index + 1, 0, 0])
    }

    async embedQuery(text) {
        const sink = global.__vectorUpsertEmbeddingCalls || (global.__vectorUpsertEmbeddingCalls = [])
        sink.push([text])
        return [1, 0, 0]
    }
}

class CountingEmbeddingsNode {
    constructor() {
        this.label = 'Probe Embeddings'
        this.name = 'countingEmbeddings'
        this.version = 1
        this.type = 'ProbeEmbeddings'
        this.icon = ''
        this.category = 'Embeddings'
        this.description = 'Records texts passed to embedDocuments'
        this.baseClasses = ['ProbeEmbeddings', 'Embeddings']
        this.inputs = []
    }

    async init() {
        return new ProbeEmbeddings()
    }
}

module.exports = { nodeClass: CountingEmbeddingsNode }

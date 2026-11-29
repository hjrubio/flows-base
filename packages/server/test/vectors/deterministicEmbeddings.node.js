'use strict'

const componentsRoot = require('path').dirname(require.resolve('flowise-components/package.json'))
const { Embeddings } = require(require.resolve('@langchain/core/embeddings', { paths: [componentsRoot] }))

class DeterministicEmbeddings extends Embeddings {
    async embedDocuments(texts) {
        return texts.map((text) => this.embed(text))
    }

    async embedQuery(text) {
        return this.embed(text)
    }

    embed(text) {
        const vector = [0, 0, 0, 0]
        const value = String(text)
        for (let i = 0; i < value.length; i += 1) {
            vector[i % vector.length] += value.charCodeAt(i)
        }
        return vector
    }
}

class DeterministicEmbeddingsNode {
    constructor() {
        this.label = 'Deterministic Embeddings'
        this.name = 'deterministicEmbeddings'
        this.version = 1
        this.type = 'DeterministicEmbeddings'
        this.category = 'Embeddings'
        this.baseClasses = ['Embeddings']
        this.inputs = []
        this.outputs = []
    }

    async init() {
        return new DeterministicEmbeddings()
    }
}

module.exports = { nodeClass: DeterministicEmbeddingsNode }

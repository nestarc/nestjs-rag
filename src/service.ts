import type { Pool } from 'pg'
import { deleteDocument, getDocumentStatus, upsertDocument } from './documents.js'
import { retrieve } from './retrieve.js'
import {
  RagError, type IndexingOptions, type RagQueue, type RagEmbedder,
  type ScopedDocument, type RetrieveInput, type UpsertDocumentInput,
} from './types.js'
import { authorizedScope, authorizeDocument, requireText, validateIndexing } from './validation.js'

export class RagService {
  private readonly pool: Pool
  private readonly queue: RagQueue
  private readonly embedder: RagEmbedder
  private readonly indexing: IndexingOptions

  constructor(pool: Pool, queue: RagQueue, embedder: RagEmbedder, indexing: IndexingOptions) {
    this.pool = pool
    this.queue = queue
    this.embedder = embedder
    validateIndexing(indexing)
    this.indexing = Object.freeze({ ...indexing })
  }

  async upsertDocument(request: UpsertDocumentInput) {
    const target = authorizeDocument(request, true)
    const { revision, title, text, format } = request
    if (!Number.isSafeInteger(revision) || revision < 0) throw new RagError('INVALID_INPUT', 'revision must be a nonnegative safe integer.')
    if (format !== 'text' && format !== 'markdown') throw new RagError('INVALID_INPUT', 'format must be text or markdown.')
    requireText(text, 'text')
    requireText(title, 'title')
    const indexing = request.indexing === undefined ? this.indexing : request.indexing
    validateIndexing(indexing)
    return upsertDocument(this.pool, this.queue, {
      ...target, revision, title, text, format,
      indexing: { model: indexing.model, dimensions: indexing.dimensions, chunkSize: indexing.chunkSize },
    })
  }

  async getDocumentStatus(request: ScopedDocument) {
    return getDocumentStatus(this.pool, authorizeDocument(request, false))
  }

  async deleteDocument(request: ScopedDocument) {
    return deleteDocument(this.pool, authorizeDocument(request, true))
  }

  async retrieve(request: RetrieveInput) {
    const scope = authorizedScope(request?.scope)
    const { query, topK } = request
    requireText(query, 'query')
    if (!query.trim() || !Number.isSafeInteger(topK) || topK < 1) {
      throw new RagError('INVALID_INPUT', 'Search requires a non-empty query and a positive integer topK.')
    }
    return retrieve(this.pool, this.embedder, this.indexing, { scope, query, topK })
  }
}

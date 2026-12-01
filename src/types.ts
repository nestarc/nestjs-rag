import type { Pool } from 'pg'

export interface RagScope {
  tenantId: string
  knowledgeBaseIds: readonly string[]
  writable: boolean
}

export interface DocumentTarget {
  tenantId: string
  knowledgeBaseId: string
  sourceId: string
}

export interface ScopedDocument extends DocumentTarget {
  scope: RagScope
}

export interface IndexingOptions {
  model: string
  dimensions: number
  /** Maximum UTF-16 code units per chunk, rounded up at a surrogate pair. */
  chunkSize: number
}

export interface UpsertDocumentInput extends ScopedDocument {
  revision: number
  text: string
  title: string
  format: 'text' | 'markdown'
  indexing?: IndexingOptions
}

export interface RetrieveInput {
  scope: RagScope
  query: string
  topK: number
}

export interface Submission {
  documentId: string
  jobId: string
}

export interface DocumentStatus extends Submission {
  revision: number
  state: 'pending' | 'processing' | 'failed' | 'ready'
  indexing: IndexingOptions
}

export interface Evidence extends DocumentTarget {
  documentId: string
  revision: number
  title: string
  text: string
  /** Half-open offsets into the original JavaScript string. */
  location: { start: number; end: number }
}

export interface RagEmbedder {
  embedDocuments(texts: string[], indexing: IndexingOptions): Promise<number[][]>
  embedQuery(query: string, indexing: IndexingOptions): Promise<number[]>
}

export interface RagJob {
  id: string
}

export interface RagQueue {
  /** A failed version may still have an active delivery acknowledging its failure. */
  enqueue(job: RagJob, retryFailed?: boolean): Promise<unknown>
}

export interface BullQueueOptions {
  type: 'bullmq'
  url: string
  name: string
  prefix?: string
  attempts?: number
}

export interface RagModuleOptions {
  pool: Pool
  embedder: RagEmbedder
  indexing: IndexingOptions
  queue: RagQueue | BullQueueOptions
}

export type RagErrorCode = 'SCOPE_REQUIRED' | 'FORBIDDEN' | 'REVISION_CONFLICT' | 'INVALID_INPUT' | 'INVALID_EMBEDDING'

export class RagError extends Error {
  readonly code: RagErrorCode

  constructor(code: RagErrorCode, message: string) {
    super(message)
    this.name = 'RagError'
    this.code = code
  }
}

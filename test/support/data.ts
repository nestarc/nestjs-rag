export function doc(tenantId: string, knowledgeBaseId: string, sourceId = 'manual/refund') {
  return { tenantId, knowledgeBaseId, sourceId }
}

export function scope(tenantId: string, knowledgeBaseIds: string[], writable = true) {
  return { tenantId, knowledgeBaseIds, writable }
}

export const defaultIndexing = { model: 'fixture-v1', dimensions: 3, chunkSize: 80 }
export type Target = ReturnType<typeof doc>
export type Indexing = typeof defaultIndexing

export function input(target: Target, revision: number, text: string, options: {
  title?: string
  format?: 'text' | 'markdown'
  indexing?: Indexing
} = {}) {
  return {
    ...target,
    revision,
    text,
    title: target.sourceId,
    format: 'text' as 'text' | 'markdown',
    indexing: defaultIndexing,
    ...options,
  }
}

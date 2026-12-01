import { RagError, type IndexingOptions, type RagScope, type ScopedDocument } from './types.js'

function validText(value: unknown): value is string {
  return typeof value === 'string' && value.isWellFormed() && !value.includes('\0')
}

function isIdentifier(value: unknown): value is string {
  return validText(value) && value.trim().length > 0
}

export function requireText(value: unknown, field: string): void {
  if (!validText(value)) throw new RagError('INVALID_INPUT', `${field} must be a valid Unicode string without null characters.`)
}

export function authorizedScope(scope: RagScope): RagScope {
  if (!scope || !isIdentifier(scope.tenantId) || typeof scope.writable !== 'boolean' || !Array.isArray(scope.knowledgeBaseIds)) {
    throw new RagError('SCOPE_REQUIRED', 'An authenticated tenant and knowledge base grant are required.')
  }
  const knowledgeBaseIds = [...scope.knowledgeBaseIds]
  if (!knowledgeBaseIds.every(isIdentifier)) {
    throw new RagError('SCOPE_REQUIRED', 'Knowledge base grants must contain non-empty IDs.')
  }
  return { tenantId: scope.tenantId, knowledgeBaseIds, writable: scope.writable }
}

export function authorizeDocument(request: ScopedDocument, write: boolean): ScopedDocument {
  const scope = authorizedScope(request?.scope)
  const { tenantId, knowledgeBaseId, sourceId } = request
  if (scope.tenantId !== tenantId || !scope.knowledgeBaseIds.includes(knowledgeBaseId) || (write && !scope.writable)) {
    throw new RagError('FORBIDDEN', 'The document is outside the allowed scope for this operation.')
  }
  if (!isIdentifier(sourceId)) throw new RagError('INVALID_INPUT', 'sourceId must be a non-empty ID.')
  return { scope, tenantId, knowledgeBaseId, sourceId }
}

export function validateIndexing(value: IndexingOptions): void {
  if (!value || !isIdentifier(value.model) || !Number.isInteger(value.dimensions) ||
      value.dimensions < 1 || value.dimensions > 16_000 || !Number.isSafeInteger(value.chunkSize) || value.chunkSize < 1) {
    throw new RagError('INVALID_INPUT', 'Indexing requires a model, 1–16000 dimensions, and a positive integer chunk size.')
  }
}

export function vectorLiteral(vector: number[], dimensions: number): string {
  if (!Array.isArray(vector) || vector.length !== dimensions) {
    throw new RagError('INVALID_EMBEDDING', 'The embedding does not match the configured dimensions.')
  }
  let nonzero = false
  for (const coordinate of vector) {
    if (typeof coordinate !== 'number' || !Number.isFinite(Math.fround(coordinate))) {
      throw new RagError('INVALID_EMBEDDING', 'Embedding coordinates must be finite float32 values.')
    }
    if (Math.fround(coordinate) !== 0) nonzero = true
  }
  if (!nonzero) throw new RagError('INVALID_EMBEDDING', 'Cosine distance requires a nonzero embedding.')
  return JSON.stringify(vector.map(Math.fround))
}

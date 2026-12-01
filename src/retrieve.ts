import type { Pool } from 'pg'
import type { Evidence, IndexingOptions, RagEmbedder, RetrieveInput } from './types.js'
import { vectorLiteral } from './validation.js'

export async function retrieve(
  pool: Pool,
  embedder: RagEmbedder,
  indexing: IndexingOptions,
  request: RetrieveInput,
): Promise<Evidence[]> {
  const { scope, query, topK } = request
  if (scope.knowledgeBaseIds.length === 0) return []

  const embedding = vectorLiteral(await embedder.embedQuery(query, indexing), indexing.dimensions)
  // pgvector's cosine operator requires equal dimensions. Keep the guard at
  // the operator as well as filtering by the active version's model metadata.
  const result = await pool.query<Evidence>(`
    SELECT d.tenant_id AS "tenantId", d.knowledge_base_id AS "knowledgeBaseId",
           d.source_id AS "sourceId", d.id AS "documentId",
           v.revision::double precision AS revision, v.title, c.content AS text,
           json_build_object('start', c.start_offset, 'end', c.end_offset) AS location
      FROM rag_documents d
      JOIN rag_document_versions v ON v.id = d.active_version_id AND v.document_id = d.id
      JOIN rag_chunks c ON c.version_id = v.id
     WHERE d.tenant_id = $1 AND d.knowledge_base_id = ANY($2::text[])
       AND v.indexing->>'model' = $3 AND v.indexing->'dimensions' = to_jsonb($4::integer)
       AND vector_dims(c.embedding) = $4
     ORDER BY CASE WHEN vector_dims(c.embedding) = $4 THEN c.embedding <=> $5::vector END,
              d.id, c.start_offset
     LIMIT $6
  `, [scope.tenantId, scope.knowledgeBaseIds, indexing.model, indexing.dimensions, embedding, topK])
  return result.rows
}

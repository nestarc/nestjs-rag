import type { Pool } from 'pg'
import { transaction } from './db.js'
import {
  RagError,
  type DocumentStatus,
  type IndexingOptions,
  type RagQueue,
  type ScopedDocument,
  type Submission,
  type UpsertDocumentInput,
} from './types.js'

export async function upsertDocument(
  pool: Pool,
  queue: RagQueue,
  input: UpsertDocumentInput & { indexing: IndexingOptions },
): Promise<Submission> {
  const { tenantId, knowledgeBaseId, sourceId, revision, title, format, text } = input
  const indexing = JSON.stringify(input.indexing)
  const { documentId, jobId, state, failedXmin } = await transaction(pool, async client => {
    // Both the insert and the conflict path lock this identity until the new
    // head is committed. A concurrent submitter then sees the winning version.
    const { rows: [document] } = await client.query<{ id: string; latest_version_id: string | null }>(`
      INSERT INTO rag_documents (tenant_id, knowledge_base_id, source_id)
      VALUES ($1, $2, $3)
      ON CONFLICT (tenant_id, knowledge_base_id, source_id)
      DO UPDATE SET source_id = EXCLUDED.source_id
      RETURNING id, latest_version_id
    `, [tenantId, knowledgeBaseId, sourceId])

    if (document.latest_version_id) {
      const { rows: [head] } = await client.query<{
        revision: number
        state: DocumentStatus['state']
        row_version: string
        same_source: boolean
        same_indexing: boolean
      }>(`
        SELECT revision::double precision AS revision, state, xmin::text AS row_version,
               body = $2 AND title = $3 AND format = $4 AS same_source,
               indexing = $5::jsonb AS same_indexing
        FROM rag_document_versions WHERE id = $1
      `, [document.latest_version_id, text, title, format, indexing])
      if (revision < head.revision || (revision === head.revision && !head.same_source)) {
        throw new RagError('REVISION_CONFLICT', 'A changed document must have a newer source revision.')
      }
      if (revision === head.revision && head.same_indexing) {
        return {
          documentId: document.id, jobId: document.latest_version_id,
          state: head.state,
          failedXmin: head.state === 'failed' ? head.row_version : undefined,
        }
      }
    }

    const { rows: [version] } = await client.query<{ id: string }>(`
      INSERT INTO rag_document_versions (document_id, revision, title, format, body, indexing, state)
      VALUES ($1, $2, $3, $4, $5, $6::jsonb, 'pending')
      RETURNING id
    `, [document.id, revision, title, format, text, indexing])
    await client.query('UPDATE rag_documents SET latest_version_id = $2 WHERE id = $1', [document.id, version.id])
    return { documentId: document.id, jobId: version.id, state: 'pending' }
  })

  // A worker can now read the committed body. Retrying a submission after a
  // queue outage redispatches this same version, including its stable job ID.
  if (state !== 'ready') await queue.enqueue({ id: jobId }, state === 'failed')
  if (failedXmin !== undefined) {
    // Preserve the retry signal if enqueue throws. A fast worker can even fail again
    // before enqueue returns, so only reset the exact failed row we observed.
    await pool.query(`
      UPDATE rag_document_versions SET state = 'pending'
      WHERE id = $1 AND state = 'failed' AND xmin = $2::xid
    `, [jobId, failedXmin])
  }
  return { documentId, jobId }
}

export async function getDocumentStatus(pool: Pool, target: ScopedDocument): Promise<DocumentStatus | null> {
  const { rows } = await pool.query<DocumentStatus>(`
    SELECT d.id AS "documentId", v.id AS "jobId", v.revision::double precision AS revision,
           v.state, v.indexing
    FROM rag_documents d
    JOIN rag_document_versions v ON v.id = d.latest_version_id AND v.document_id = d.id
    WHERE d.tenant_id = $1 AND d.knowledge_base_id = $2 AND d.source_id = $3
  `, [target.tenantId, target.knowledgeBaseId, target.sourceId])
  return rows[0] ?? null
}

export async function deleteDocument(pool: Pool, target: ScopedDocument): Promise<void> {
  await pool.query(`
    DELETE FROM rag_documents WHERE tenant_id = $1 AND knowledge_base_id = $2 AND source_id = $3
  `, [target.tenantId, target.knowledgeBaseId, target.sourceId])
}

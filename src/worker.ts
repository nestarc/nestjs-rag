import type { Pool, PoolClient } from 'pg'
import { transaction } from './db.js'
import { RagError, type IndexingOptions, type RagEmbedder, type RagJob } from './types.js'
import { vectorLiteral } from './validation.js'

type SourceVersion = { body: string; indexing: IndexingOptions }
type Chunk = { start: number; end: number; text: string }
type EmbeddedBatch = { chunks: Chunk[]; vectors: string[] }

function* chunkBatches(body: string, chunkSize: number): Generator<Chunk[]> {
  let batch: Chunk[] = []
  for (let start = 0; start < body.length;) {
    let end = Math.min(start + chunkSize, body.length)
    // Offsets are UTF-16 indices suitable for slicing the original JS string.
    // A supplementary character must stay intact even with chunkSize = 1.
    const next = body.charCodeAt(end)
    if (next >= 0xdc00 && next <= 0xdfff) end++
    batch.push({ start, end, text: body.slice(start, end) })
    start = end
    if (batch.length === 64) {
      yield batch
      batch = []
    }
  }
  if (batch.length) yield batch
}

// The document row serializes publication with superseding submissions and
// deletions. The same guard also makes a delivered, already active job a no-op.
async function lockUnpublishedVersion(client: PoolClient, versionId: string) {
  const { rows } = await client.query<{ id: string }>(`
    SELECT d.id FROM rag_document_versions v
    JOIN rag_documents d ON d.id = v.document_id
    WHERE v.id = $1 AND d.latest_version_id = v.id
      AND d.active_version_id IS DISTINCT FROM v.id
    FOR UPDATE OF d
  `, [versionId])
  return rows[0]?.id
}

export class RagWorker {
  private readonly pool: Pool
  private readonly embedder: RagEmbedder

  constructor(pool: Pool, embedder: RagEmbedder) {
    this.pool = pool
    this.embedder = embedder
  }

  async process(job: RagJob): Promise<void> {
    const version = await transaction(this.pool, async client => {
      if (!await lockUnpublishedVersion(client, job.id)) return
      const { rows } = await client.query<SourceVersion>(`
        UPDATE rag_document_versions SET state = 'processing'
        WHERE id = $1 RETURNING body, indexing
      `, [job.id])
      return rows[0]
    })
    if (!version) return

    try {
      const batches: EmbeddedBatch[] = []
      for (const chunks of chunkBatches(version.body, version.indexing.chunkSize)) {
        const embeddings = await this.embedder.embedDocuments(chunks.map(chunk => chunk.text), version.indexing)
        if (!Array.isArray(embeddings) || embeddings.length !== chunks.length) {
          throw new RagError('INVALID_EMBEDDING', 'The embedder must return one vector per document chunk')
        }
        batches.push({ chunks, vectors: embeddings.map(value => vectorLiteral(value, version.indexing.dimensions)) })
      }
      await transaction(this.pool, async client => {
        const documentId = await lockUnpublishedVersion(client, job.id)
        if (!documentId) return
        for (const { chunks, vectors } of batches) {
          await client.query(`
            INSERT INTO rag_chunks (version_id, start_offset, end_offset, content, embedding)
            SELECT $1, start_offset, end_offset, content, embedding::vector
            FROM unnest($2::integer[], $3::integer[], $4::text[], $5::text[])
              AS batch(start_offset, end_offset, content, embedding)
          `, [job.id, chunks.map(c => c.start), chunks.map(c => c.end), chunks.map(c => c.text), vectors])
        }
        await client.query("UPDATE rag_document_versions SET state = 'ready' WHERE id = $1", [job.id])
        await client.query('UPDATE rag_documents SET active_version_id = $2 WHERE id = $1', [documentId, job.id])
      })
    } catch (error) {
      const stillCurrent = await transaction(this.pool, async client => {
        if (!await lockUnpublishedVersion(client, job.id)) return false
        await client.query("UPDATE rag_document_versions SET state = 'failed' WHERE id = $1", [job.id])
        return true
      })
      if (stillCurrent) throw error
    }
  }
}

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

  /** A queue that will automatically redeliver this attempt can keep its status pending. */
  process(job: RagJob, willRetry: (error: unknown) => boolean): Promise<void>
  process(job: RagJob): Promise<void>
  async process({ id }: RagJob, willRetry?: (error: unknown) => boolean): Promise<void> {
    const version = await transaction(this.pool, async client => {
      if (!await lockUnpublishedVersion(client, id)) return
      const { rows } = await client.query<SourceVersion>(`
        UPDATE rag_document_versions SET state = 'processing'
        WHERE id = $1 RETURNING body, indexing
      `, [id])
      return rows[0]
    })
    if (!version) return

    try {
      const batches: EmbeddedBatch[] = []
      for (const chunks of chunkBatches(version.body, version.indexing.chunkSize)) {
        // Keep the persisted settings independent of any changes made by the host adapter.
        const embeddings = await this.embedder.embedDocuments(chunks.map(chunk => chunk.text), { ...version.indexing })
        if (!Array.isArray(embeddings) || embeddings.length !== chunks.length) {
          throw new RagError('INVALID_EMBEDDING', 'The embedder must return one vector per document chunk')
        }
        // Iterate the chunks so holes in a sparse response also go through validation.
        const vectors = chunks.map((_, i) => vectorLiteral(embeddings[i], version.indexing.dimensions))
        batches.push({ chunks, vectors })
      }
      await transaction(this.pool, async client => {
        const documentId = await lockUnpublishedVersion(client, id)
        if (!documentId) return
        for (const { chunks, vectors } of batches) {
          await client.query(`
            INSERT INTO rag_chunks (version_id, start_offset, end_offset, content, embedding)
            SELECT $1, start_offset, end_offset, content, embedding::vector
            FROM unnest($2::integer[], $3::integer[], $4::text[], $5::text[])
              AS batch(start_offset, end_offset, content, embedding)
          `, [id, chunks.map(c => c.start), chunks.map(c => c.end), chunks.map(c => c.text), vectors])
        }
        await client.query("UPDATE rag_document_versions SET state = 'ready' WHERE id = $1", [id])
        await client.query('UPDATE rag_documents SET active_version_id = $2 WHERE id = $1', [documentId, id])
      })
    } catch (error) {
      const retrying = typeof willRetry === 'function' && willRetry(error) === true
      const stillCurrent = await transaction(this.pool, async client => {
        if (!await lockUnpublishedVersion(client, id)) return false
        await client.query('UPDATE rag_document_versions SET state = $2 WHERE id = $1', [id, retrying ? 'pending' : 'failed'])
        return true
      })
      if (stillCurrent) throw error
    }
  }
}

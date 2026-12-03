import type { Pool, PoolClient } from 'pg'

export async function transaction<T>(pool: Pool, work: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect()
  let discard = false
  try {
    await client.query('BEGIN')
    const result = await work(client)
    await client.query('COMMIT')
    return result
  } catch (error) {
    try {
      await client.query('ROLLBACK')
    } catch {
      discard = true
    }
    throw error
  } finally {
    client.release(discard)
  }
}

async function installRetrievalStatistics(client: PoolClient): Promise<void> {
  const { rows: [server] } = await client.query<{ server_version_num: string }>('SHOW server_version_num')
  if (Number(server.server_version_num) < 140000) return // Expression statistics require PostgreSQL 14.

  const { rows } = await client.query<{ stxname: string }>(`
    SELECT s.stxname FROM pg_statistic_ext s
    JOIN pg_namespace n ON n.oid = s.stxnamespace
    WHERE n.nspname = current_schema() AND (s.stxname, s.stxrelid) IN (
      ('rag_versions_embedding_space_stats', 'rag_document_versions'::regclass),
      ('rag_chunks_embedding_dims_stats', 'rag_chunks'::regclass)
    )
  `)
  // Match the predicates in retrieve.ts. Collect each new statistic immediately on upgrades.
  if (!rows.some(row => row.stxname === 'rag_versions_embedding_space_stats')) {
    await client.query(`
      CREATE STATISTICS rag_versions_embedding_space_stats (mcv, dependencies)
        ON (indexing->>'model'), (indexing->'dimensions') FROM rag_document_versions;
      ANALYZE rag_document_versions (indexing);
    `)
  }
  if (!rows.some(row => row.stxname === 'rag_chunks_embedding_dims_stats')) {
    await client.query(`
      CREATE STATISTICS rag_chunks_embedding_dims_stats
        ON (vector_dims(embedding)) FROM rag_chunks;
      ANALYZE rag_chunks (embedding);
    `)
  }
}

/** Install pgvector and the RAG tables in the pool's current database and schema. */
export async function migrateRag(pool: Pool): Promise<void> {
  await transaction(pool, async client => {
    // Extension installation is shared even by applications using separate schemas.
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended('@nestarc/rag:migrate', 0))")
    await client.query('CREATE EXTENSION IF NOT EXISTS vector WITH SCHEMA public')
    await client.query(`
      CREATE TABLE IF NOT EXISTS rag_documents (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        tenant_id text NOT NULL,
        knowledge_base_id text NOT NULL,
        source_id text NOT NULL,
        latest_version_id uuid,
        active_version_id uuid,
        UNIQUE (tenant_id, knowledge_base_id, source_id)
      );

      CREATE TABLE IF NOT EXISTS rag_document_versions (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        document_id uuid NOT NULL REFERENCES rag_documents(id) ON DELETE CASCADE,
        revision bigint NOT NULL CHECK (revision >= 0),
        title text NOT NULL,
        format text NOT NULL CHECK (format IN ('text', 'markdown')),
        body text NOT NULL,
        indexing jsonb NOT NULL,
        state text NOT NULL DEFAULT 'pending'
          CHECK (state IN ('pending', 'processing', 'ready', 'failed')),
        UNIQUE (document_id, id)
      );

      CREATE TABLE IF NOT EXISTS rag_chunks (
        version_id uuid NOT NULL REFERENCES rag_document_versions(id) ON DELETE CASCADE,
        start_offset integer NOT NULL CHECK (start_offset >= 0),
        end_offset integer NOT NULL CHECK (end_offset > start_offset),
        content text NOT NULL,
        embedding vector NOT NULL,
        PRIMARY KEY (version_id, start_offset)
      );
    `)

    // A document may publish only its own versions. Deferred checks allow both
    // sides of the reference to be created, replaced or deleted in one transaction.
    const { rows } = await client.query<{ conname: string }>(
      "SELECT conname FROM pg_constraint WHERE conrelid = 'rag_documents'::regclass",
    )
    for (const column of ['latest_version_id', 'active_version_id']) {
      const name = `rag_documents_${column}_fk`
      if (!rows.some(row => row.conname === name)) {
        await client.query(`
          ALTER TABLE rag_documents ADD CONSTRAINT ${name}
          FOREIGN KEY (id, ${column}) REFERENCES rag_document_versions(document_id, id)
          DEFERRABLE INITIALLY DEFERRED
        `)
      }
    }
    await installRetrievalStatistics(client)
  })
}

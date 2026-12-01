import { randomUUID } from 'node:crypto'
import type { TestContext } from 'node:test'
import { Pool, type PoolClient, escapeIdentifier } from 'pg'

export { createCommitControl } from './commit-control.ts'

export async function createDatabase(t: TestContext) {
  const address = process.env.RAG_TEST_DATABASE_URL
  if (!address) throw new Error('Set RAG_TEST_DATABASE_URL to a dedicated PostgreSQL test database.')
  const schema = `rag_test_${randomUUID().replaceAll('-', '')}`
  const database = new URL(address)
  const scopedOptions = [database.searchParams.get('options'), `-c search_path=${schema},public`]
  database.searchParams.set('options', scopedOptions.filter(Boolean).join(' '))
  const databaseUrl = database.toString()
  const admin = new Pool({ connectionString: address, max: 1, connectionTimeoutMillis: 5_000 })
  const pools: Pool[] = []
  let created = false

  t.after(async () => {
    try {
      await Promise.all(pools.map(pool => pool.end()))
      if (created) await admin.query(`DROP SCHEMA ${escapeIdentifier(schema)} CASCADE`)
    } finally {
      await admin.end()
    }
  })

  // Different test files can start simultaneously against a freshly created database.
  const client = await admin.connect()
  try {
    await client.query('BEGIN')
    await client.query('SELECT pg_advisory_xact_lock(718206523)')
    await client.query('CREATE EXTENSION IF NOT EXISTS vector WITH SCHEMA public')
    await client.query(`CREATE SCHEMA ${escapeIdentifier(schema)}`)
    await client.query('COMMIT')
    created = true
  } catch (error) {
    await client.query('ROLLBACK')
    throw error
  } finally {
    client.release()
  }

  const newPool = () => {
    const pool = new Pool({ connectionString: databaseUrl, max: 4, connectionTimeoutMillis: 5_000 })
    pools.push(pool)
    return pool
  }
  return { databaseUrl, schema, pool: newPool(), newPool }
}

// Only the storage probe knows the migration layout. Behavior assertions call the public service.
const storageTables = ['rag_documents', 'rag_document_versions', 'rag_chunks']

async function currentTestSchema(connection: Pool | PoolClient): Promise<string> {
  const { rows: [row] } = await connection.query<{ schema: string }>('SELECT current_schema() AS schema')
  if (!/^rag_test_[0-9a-f]{32}$/.test(row.schema)) {
    throw new Error('The inspection connection must use this test’s isolated schema.')
  }
  return row.schema
}

export async function inspectDatabase(pool: Pool) {
  const schema = await currentTestSchema(pool)
  const { rows: tables } = await pool.query<{ tablename: string }>(
    'SELECT tablename FROM pg_tables WHERE schemaname = $1 ORDER BY tablename', [schema],
  )
  for (const name of storageTables) {
    if (!tables.some(row => row.tablename === name)) throw new Error(`Missing migrated table: ${name}`)
  }
  const snapshot: Record<string, unknown[]> = {}
  for (const { tablename } of tables) {
    const qualified = `${escapeIdentifier(schema)}.${escapeIdentifier(tablename)}`
    const { rows } = await pool.query(
      `SELECT to_jsonb(item) AS value FROM ${qualified} AS item ORDER BY to_jsonb(item)::text`,
    )
    snapshot[tablename] = rows.map(row => row.value)
  }
  return snapshot
}

type DocumentTarget = { tenantId: string; knowledgeBaseId: string; sourceId: string }

// The querying worker sees its own uncommitted changes, so a staging transaction
// cannot accidentally satisfy the activation barrier in R05.
export async function isActiveRevision(client: PoolClient, target: DocumentTarget, expectedText: string) {
  const schema = escapeIdentifier(await currentTestSchema(client))
  const { rows: [row] } = await client.query<{ active: boolean }>(`
    SELECT EXISTS (
      SELECT FROM ${schema}.rag_documents d
      JOIN ${schema}.rag_document_versions v ON v.document_id = d.id AND v.id = d.active_version_id
      WHERE d.tenant_id = $1 AND d.knowledge_base_id = $2 AND d.source_id = $3 AND v.body = $4
    ) AS active
  `, [target.tenantId, target.knowledgeBaseId, target.sourceId, expectedText])
  return row.active
}

type PayloadCounts = {
  originals: number
  chunks: number
  vectors: number
  activeVersions: number
  activeChunks: number
}

export async function inspectPayload(pool: Pool, target: DocumentTarget): Promise<PayloadCounts> {
  const schema = escapeIdentifier(await currentTestSchema(pool))
  const { rows: [row] } = await pool.query<PayloadCounts & { orphaned: boolean }>(`
    WITH documents AS (
      SELECT id, active_version_id FROM ${schema}.rag_documents
      WHERE tenant_id = $1 AND knowledge_base_id = $2 AND source_id = $3
    ), versions AS (
      SELECT v.id, v.body, v.id = d.active_version_id AS active
      FROM ${schema}.rag_document_versions v JOIN documents d ON d.id = v.document_id
    ), parts AS (
      SELECT c.embedding, v.active
      FROM ${schema}.rag_chunks c JOIN versions v ON v.id = c.version_id
    )
    SELECT
      (SELECT count(body)::int FROM versions) AS originals,
      (SELECT count(*)::int FROM parts) AS chunks,
      (SELECT count(embedding)::int FROM parts) AS vectors,
      (SELECT count(*)::int FROM versions WHERE active) AS "activeVersions",
      (SELECT count(*)::int FROM parts WHERE active) AS "activeChunks",
      EXISTS (
        SELECT FROM ${schema}.rag_document_versions v
        WHERE NOT EXISTS (SELECT FROM ${schema}.rag_documents d WHERE d.id = v.document_id)
      ) OR EXISTS (
        SELECT FROM ${schema}.rag_chunks c
        WHERE NOT EXISTS (SELECT FROM ${schema}.rag_document_versions v WHERE v.id = c.version_id)
      ) AS orphaned
  `, [target.tenantId, target.knowledgeBaseId, target.sourceId])
  const { orphaned, ...counts } = row
  if (orphaned) throw new Error('Stored document versions or chunks are orphaned in the test schema.')
  return counts
}

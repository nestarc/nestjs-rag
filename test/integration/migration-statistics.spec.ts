import assert from 'node:assert/strict'
import test from 'node:test'
import { createDatabase } from '../support/database.ts'

test('migration collects retrieval statistics for existing data once in the application schema', async t => {
  const packageName = '@nestarc/rag'
  const { migrateRag }: typeof import('../../src/index.js') = await import(packageName)
  const { pool } = await createDatabase(t)
  await migrateRag(pool)

  const { rows: objects } = await pool.query(`
    SELECT s.stxname AS name, t.relname AS relation
    FROM pg_statistic_ext s JOIN pg_class t ON t.oid = s.stxrelid
    WHERE s.stxnamespace = current_schema()::regnamespace AND t.relnamespace = s.stxnamespace
    ORDER BY s.stxname
  `)
  const { rows: [server] } = await pool.query('SHOW server_version_num')
  if (Number(server.server_version_num) < 140000) {
    assert.deepEqual(objects, [])
    return
  }
  assert.deepEqual(objects, [
    { name: 'rag_chunks_embedding_dims_stats', relation: 'rag_chunks' },
    { name: 'rag_versions_embedding_space_stats', relation: 'rag_document_versions' },
  ])

  // Recreate a populated installation from before expression statistics were introduced.
  await pool.query(`
    DROP STATISTICS rag_chunks_embedding_dims_stats, rag_versions_embedding_space_stats;
    ALTER TABLE rag_document_versions SET (autovacuum_enabled = false);
    ALTER TABLE rag_chunks SET (autovacuum_enabled = false);
    WITH docs AS (
      INSERT INTO rag_documents (tenant_id, knowledge_base_id, source_id)
      SELECT 'customer', 'support', n::text FROM generate_series(1, 8) n RETURNING id
    ), versions AS (
      INSERT INTO rag_document_versions (document_id, revision, title, format, body, indexing)
      SELECT id, 1, 'Q', 'text', 'A', '{"model":"fixture","dimensions":3}' FROM docs RETURNING id
    )
    INSERT INTO rag_chunks (version_id, start_offset, end_offset, content, embedding)
    SELECT id, 0, 1, 'A', '[1,1,1]' FROM versions;
  `)
  const expressionValues = async () => (await pool.query(`
    SELECT statistics_name AS name, most_common_vals::text AS values
    FROM pg_stats_ext_exprs WHERE statistics_schemaname = current_schema()
    ORDER BY statistics_name, most_common_vals::text COLLATE "C"
  `)).rows
  await migrateRag(pool)
  const collected = await expressionValues()
  assert.deepEqual(collected, [
    { name: 'rag_chunks_embedding_dims_stats', values: '{3}' },
    { name: 'rag_versions_embedding_space_stats', values: '{3}' },
    { name: 'rag_versions_embedding_space_stats', values: '{fixture}' },
  ])

  // A second installation-time ANALYZE would replace the known expression values.
  await pool.query(`
    UPDATE rag_document_versions SET indexing = '{"model":"updated","dimensions":2}';
    UPDATE rag_chunks SET embedding = '[1,1]';
  `)
  await migrateRag(pool)
  assert.deepEqual(await expressionValues(), collected)

  // Repair each missing object without refreshing the other table's statistics.
  await pool.query('DROP STATISTICS rag_chunks_embedding_dims_stats')
  await migrateRag(pool)
  assert.deepEqual(await expressionValues(), [
    { name: 'rag_chunks_embedding_dims_stats', values: '{2}' },
    { name: 'rag_versions_embedding_space_stats', values: '{3}' },
    { name: 'rag_versions_embedding_space_stats', values: '{fixture}' },
  ])

  await pool.query(`
    UPDATE rag_chunks SET embedding = '[1]';
    DROP STATISTICS rag_versions_embedding_space_stats;
  `)
  await migrateRag(pool)
  assert.deepEqual(await expressionValues(), [
    { name: 'rag_chunks_embedding_dims_stats', values: '{2}' },
    { name: 'rag_versions_embedding_space_stats', values: '{2}' },
    { name: 'rag_versions_embedding_space_stats', values: '{updated}' },
  ])
})

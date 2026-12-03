import { randomUUID } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import pg from 'pg'
import { runAcceptance } from './acceptance.mjs'
import { startHost } from './host.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const file = resolve(process.argv[2] ?? resolve(here, 'results/short/acceptance.json'))
const connectionString = process.env.RAG_TEST_DATABASE_URL ?? 'postgres://rag_test:rag_test@127.0.0.1:55432/rag_test'
const redisUrl = process.env.RAG_TEST_REDIS_URL ?? 'redis://127.0.0.1:56379'
process.env.BENCH_PACKAGE_ENTRY ??= resolve(here, '.runtime/consumer/node_modules/@nestarc/rag/dist/index.js')
const indexing = { model: 'acceptance-fixed-v1', dimensions: 3, chunkSize: 800 }
const baseEmbedder = {
  async embedQuery() { return [1, 1, 1] },
  async embedDocuments(texts) { return texts.map(() => [1, 1, 1]) },
}
const admin = new pg.Pool({ connectionString, connectionTimeoutMillis: 5_000 })
const results = { started: new Date().toISOString(), node: process.version, embedder: indexing.model, variants: {} }
try {
  for (const variant of ['A', 'B']) {
    const schema = 'bench_accept_' + randomUUID().replaceAll('-', '')
    await admin.query('CREATE SCHEMA ' + schema)
    const pool = new pg.Pool({ connectionString, options: '-c search_path=' + schema + ',public', connectionTimeoutMillis: 5_000 })
    try {
      results.variants[variant] = await runAcceptance({
        baseEmbedder,
        makeHost: options => startHost({ ...options, variant, pool, indexing, redisUrl, prefix: schema }),
      })
    } catch (error) {
      results.variants[variant] = { passed: false, checks: [], error: error.stack }
    } finally {
      await pool.end()
      await admin.query('DROP SCHEMA ' + schema + ' CASCADE')
    }
  }
} finally {
  await admin.end()
  results.finished = new Date().toISOString()
  await mkdir(dirname(file), { recursive: true })
  await writeFile(file, JSON.stringify(results, null, 2) + '\n')
}
for (const [variant, result] of Object.entries(results.variants)) {
  console.log(variant, result.passed ? 'PASS' : 'FAIL', JSON.stringify(result.checks))
  if (!result.passed) process.exitCode = 1
}

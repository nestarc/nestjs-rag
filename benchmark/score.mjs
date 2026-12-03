import { createHash, randomUUID } from 'node:crypto'
import { mkdir, rename, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import pg from 'pg'
import { createEmbedders } from './embedder.mjs'
import { startHost } from './host.mjs'
import { evaluateQuality, makeQualityFixture } from './quality.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const file = resolve(process.argv[2] ?? resolve(here, 'results/short/quality.json'))
process.env.BENCH_PACKAGE_ENTRY ??= resolve(here, '.runtime/consumer/node_modules/@nestarc/rag/dist/index.js')
const connectionString = process.env.RAG_TEST_DATABASE_URL ?? 'postgres://rag_test:rag_test@127.0.0.1:55432/rag_test'
const redisUrl = process.env.RAG_TEST_REDIS_URL ?? 'redis://127.0.0.1:56379'

async function post(url, route, token, body) {
  const response = await fetch(url + '/' + route, { method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
    body: JSON.stringify(body), signal: AbortSignal.timeout(15_000) })
  const value = await response.json()
  if (!response.ok) throw new Error(route + ' HTTP ' + response.status + ' ' + JSON.stringify(value))
  return value
}

async function seed(url, fixture) {
  const revisions = [...new Set(fixture.docs.map(doc => doc.revision))].sort((a, b) => a - b)
  for (const revision of revisions) {
    const submissions = []
    for (const doc of fixture.docs.filter(doc => doc.revision === revision)) {
      const token = doc.tenantId + '-writer'
      const { jobId } = await post(url, 'upsert', token, doc)
      submissions.push({ doc, jobId, token })
    }
    const deadline = Date.now() + 180_000
    let pending = submissions
    while (pending.length) {
      if (Date.now() >= deadline) throw new Error('Timed out waiting for ' + pending.length + ' submissions')
      const unresolved = []
      for (const item of pending) {
        const { tenantId, knowledgeBaseId, sourceId } = item.doc
        const status = await post(url, 'status', item.token, { tenantId, knowledgeBaseId, sourceId })
        if (status?.jobId !== item.jobId || status.revision !== revision || status.state === 'failed') {
          throw new Error('Unexpected submission status ' + JSON.stringify({ sourceId, status, expectedJob: item.jobId }))
        }
        if (status.state !== 'ready') unresolved.push(item)
      }
      pending = unresolved
      if (pending.length) await delay(50)
    }
  }
}

const fixture = makeQualityFixture()
const serialized = JSON.stringify(fixture, null, 2) + '\n'
await mkdir(dirname(file), { recursive: true })
await writeFile(resolve(dirname(file), 'quality-fixture.json'), serialized)
const metadata = { started: new Date().toISOString(), node: process.version,
  snapshotSha256: createHash('sha256').update(serialized).digest('hex'), source: fixture.provenance }
const admin = new pg.Pool({ connectionString, connectionTimeoutMillis: 5_000 })
const results = { metadata }
let model
try {
  model = await createEmbedders()
  metadata.embedding = model.modelInfo
  for (const variant of ['A', 'B']) {
    const schema = 'bench_quality_' + randomUUID().replaceAll('-', '')
    await admin.query('CREATE SCHEMA ' + schema)
    const pool = new pg.Pool({ connectionString, options: '-c search_path=' + schema + ',public', connectionTimeoutMillis: 5_000 })
    let host
    try {
      host = await startHost({ variant, pool, embedder: model.live, indexing: model.indexing, redisUrl,
        prefix: schema, principals: fixture.principals })
      await seed(host.url, fixture)
      results[variant] = await evaluateQuality({ fixture, search: (token, query, topK) => post(host.url, 'search', token, { query, topK }) })
      console.log(variant, JSON.stringify(results[variant].summary.bySplit))
      if (Object.values(results[variant].summary.bySplit).some(split => split.errors || split.violations)) process.exitCode = 1
    } finally {
      try { await host?.close() } finally {
        await pool.end()
        await admin.query('DROP SCHEMA ' + schema + ' CASCADE')
      }
    }
  }
  metadata.finished = new Date().toISOString()
  const temporary = file + '.' + randomUUID() + '.tmp'
  await writeFile(temporary, JSON.stringify(results, null, 2) + '\n')
  await rename(temporary, file)
} finally {
  await admin.end()
  await model?.close()
}

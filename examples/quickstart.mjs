import 'reflect-metadata'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { NestFactory } from '@nestjs/core'
import { migrateRag, RagModule, RagService } from '@nestarc/rag'
import pg from 'pg'

// This local model only recognizes two keywords. The last coordinate keeps every vector nonzero.
function keywordVector(text) {
  return [Number(/\brefunds?\b/i.test(text)), Number(/\bshipping\b/i.test(text)), 1]
}

const embedder = {
  async embedDocuments(texts) { return texts.map(keywordVector) },
  async embedQuery(query) { return keywordVector(query) },
}

async function waitUntilReady(rag, target, jobId) {
  const deadline = Date.now() + 15_000
  while (Date.now() < deadline) {
    const status = await rag.getDocumentStatus(target)
    if (status?.jobId !== jobId) throw new Error(`Indexing job ${jobId} is no longer current`)
    if (status.state === 'ready') return
    // The built-in BullMQ adapter reports pending between automatic attempts.
    if (status.state === 'failed') throw new Error(`Indexing job ${jobId} failed`)
    await delay(50)
  }
  throw new Error(`Timed out waiting for indexing job ${jobId}`)
}

const runId = randomUUID()
const policies = [{ tenant: 'Acme', days: 14 }, { tenant: 'Orbit', days: 30 }].map(({ tenant, days }) => {
  const tenantId = `quickstart-${runId}-${tenant}`
  const scope = { tenantId, knowledgeBaseIds: ['support'], writable: true }
  const target = { tenantId, knowledgeBaseId: 'support', sourceId: 'manual/refund', scope }
  return { tenant, days, target }
})

async function showRefundPolicies(rag) {
  try {
    for (const { days, target } of policies) {
      const { jobId } = await rag.upsertDocument({
        ...target, revision: 1, title: 'Refund policy', format: 'text',
        text: `Refunds are available for ${days} days.`,
      })
      await waitUntilReady(rag, target, jobId)
    }

    const query = 'When can I get a refund?'
    for (const { tenant, target } of policies) {
      const scope = { ...target.scope, writable: false }
      const [hit] = await rag.retrieve({ scope, query, topK: 1 })
      if (!hit) throw new Error(`No refund policy found for ${tenant}`)
      console.log(`${tenant} | ${hit.sourceId} | revision ${hit.revision} | ${hit.text}`)
    }
  } finally {
    for (const { target } of policies) await rag.deleteDocument(target)
  }
}

// These loopback addresses and credentials belong to test/compose.yml.
const pool = new pg.Pool({
  connectionString: 'postgres://rag_test:rag_test@127.0.0.1:55432/rag_test',
  connectionTimeoutMillis: 5_000,
  statement_timeout: 5_000,
})
let app
try {
  await migrateRag(pool)
  const module = RagModule.register({
    pool, embedder,
    indexing: { model: 'quickstart-keywords-v1', dimensions: 3, chunkSize: 128 },
    queue: { type: 'bullmq', url: 'redis://127.0.0.1:56379', name: 'index', prefix: `rag-quickstart-${runId}` },
  })
  app = await NestFactory.createApplicationContext(module, { logger: false, abortOnError: false })
  await showRefundPolicies(app.get(RagService))
} finally {
  try {
    await app?.close()
  } finally {
    await pool.end()
  }
}

// Copied into the temporary consumer project and run with its own node_modules.
import 'reflect-metadata'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { Module } from '@nestjs/common'
import { NestFactory } from '@nestjs/core'
import { Queue, QueueEvents } from 'bullmq'
import Redis from 'ioredis'
import pg from 'pg'
import { migrateRag, RagModule, RagService } from '@nestarc/rag'

const sourceId = 'manual/refund'
const title = 'Refund policy'
const query = 'How long is the refund period?'
const allowedText = 'Refunds are available for 14 days.'
const otherText = 'Refunds are available for 97 days.'
const knowledgeBaseId = 'support'

function scope(tenantId, writable = false) {
  return { tenantId, knowledgeBaseIds: [knowledgeBaseId], writable }
}

async function waitFor(label, read, matches) {
  const deadline = Date.now() + 10_000
  let actual
  do {
    actual = await read()
    if (matches(actual)) return actual
    await delay(30)
  } while (Date.now() < deadline)
  assert.fail(`Timed out waiting for ${label}. Last observation: ${JSON.stringify(actual)}`)
}

async function index(rag, tenantId, revision, text) {
  const target = { tenantId, knowledgeBaseId, sourceId }
  const write = scope(tenantId, true)
  const submitted = await rag.upsertDocument({
    scope: write, ...target, revision, text, title, format: 'text',
  })
  assert.ok(submitted.documentId)
  assert.ok(submitted.jobId)
  await waitFor(
    `${tenantId} revision ${revision} to become searchable`,
    () => rag.getDocumentStatus({ scope: write, ...target }),
    status => status?.state === 'ready' && status.revision === revision,
  )
  return submitted
}

// Consumer-owned answer flow: the generator receives only retrieved text, and
// callers can trace each generated answer back to the retrieved document.
async function answerQuestion(rag, caller, generate) {
  const evidence = await rag.retrieve({ scope: caller, query, topK: 5 })
  const answer = await generate({ query, context: evidence.map(hit => hit.text) })
  const sources = evidence.map(({ documentId, sourceId, revision, location }) => ({
    documentId, sourceId, revision, location,
  }))
  return { answer, sources }
}

async function run(mode) {
  assert.ok(['answer', 'retry'].includes(mode), 'unknown consumer scenario')
  const url = process.env.RAG_TEST_REDIS_URL
  assert.ok(url, 'RAG_TEST_REDIS_URL is required for the BullMQ acceptance tests')
  assert.ok(process.env.RAG_TEST_DATABASE_URL, 'a disposable test database is required')
  const pool = new pg.Pool({ connectionString: process.env.RAG_TEST_DATABASE_URL })
  const prefix = `rag-e2e-${randomUUID()}`
  const name = 'index'
  const connection = new Redis(url, { maxRetriesPerRequest: null })
  const queue = new Queue(name, { connection, prefix })
  const events = new QueueEvents(name, { connection, prefix, lastEventId: '0-0' })
  const deliveries = new Map()
  events.on('active', ({ jobId }) => deliveries.set(jobId, (deliveries.get(jobId) ?? 0) + 1))

  let failures = 0
  const embedder = {
    async embedDocuments(texts) {
      if (mode === 'retry' && failures === 0 && texts.includes(allowedText)) {
        failures++
        throw new Error('transient embedding failure injected by the consumer')
      }
      // The other tenant is the closest vector to the query.
      return texts.map(text => text === otherText ? [1, 0, 0] : [0.8, 0.2, 0])
    },
    async embedQuery() { return [1, 0, 0] },
  }

  let app
  try {
    await migrateRag(pool)
    await events.waitUntilReady()
    class ConsumerModule {}
    Module({
      imports: [RagModule.register({
        pool, queue: { type: 'bullmq', name, url, prefix, attempts: 2 },
        embedder, indexing: { model: 'fixture-v1', dimensions: 3, chunkSize: 80 },
      })],
    })(ConsumerModule)
    app = await NestFactory.createApplicationContext(ConsumerModule, {
      logger: false, abortOnError: false,
    })
    const rag = app.get(RagService)
    const other = await index(rag, 'B', 1, otherText)
    await waitFor('the other tenant to pass through BullMQ', () => deliveries.get(other.jobId), count => count === 1)
    const allowed = await index(rag, 'A', 2, allowedText)
    const evidence = await rag.retrieve({ scope: scope('A'), query, topK: 10 })
    assert.deepEqual(
      evidence.map(hit => [hit.tenantId, hit.knowledgeBaseId, hit.documentId, hit.sourceId, hit.revision, hit.text]),
      [['A', knowledgeBaseId, allowed.documentId, sourceId, 2, allowedText]],
    )

    if (mode === 'answer') {
      let modelInput
      const result = await answerQuestion(rag, scope('A'), async input => {
        modelInput = input
        return input.context.join('\n')
      })
      assert.deepEqual(modelInput, { query, context: [allowedText] })
      assert.deepEqual(result, {
        answer: allowedText,
        sources: [{ documentId: allowed.documentId, sourceId, revision: 2, location: { start: 0, end: allowedText.length } }],
      })
      await waitFor('the allowed tenant to pass through BullMQ', () => deliveries.get(allowed.jobId), count => count === 1)
    } else {
      assert.equal(failures, 1)
      // BullMQ emits "active" for every actual delivery. An embedder that
      // recovers inline without a queue retry cannot satisfy this assertion.
      await waitFor('a second BullMQ delivery of the failed job', () => deliveries.get(allowed.jobId), count => count === 2)
      const otherEvidence = await rag.retrieve({ scope: scope('B'), query, topK: 10 })
      assert.deepEqual(otherEvidence.map(hit => [hit.documentId, hit.revision, hit.text]), [[other.documentId, 1, otherText]])
    }
  } finally {
    try {
      await app?.close()
    } finally {
      try {
        await queue.obliterate({ force: true })
      } finally {
        await Promise.allSettled([events.close(), queue.close()])
        connection.disconnect()
        if (!pool.ended) await pool.end()
      }
    }
  }
}

await run(process.argv[2])

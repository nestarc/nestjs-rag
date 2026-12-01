import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { Test } from '@nestjs/testing'
import { Queue, QueueEvents } from 'bullmq'
import { createEmbedder, createGate } from '../support/controls.ts'
import { createDatabase } from '../support/database.ts'
import { defaultIndexing, doc, input, scope } from '../support/data.ts'

test('an explicit retry survives the final active BullMQ delivery and coalesces repeats', async t => {
  const name = '@nestarc/rag'
  const { RagModule, RagService, RagWorker, migrateRag }: typeof import('../../src/index.ts') = await import(name)
  const url = process.env.RAG_TEST_REDIS_URL
  assert.ok(url, 'RAG_TEST_REDIS_URL is required')
  const { pool } = await createDatabase(t)
  await migrateRag(pool)
  const prefix = `rag-retry-${randomUUID()}`
  const redis = { prefix, connection: { url } }
  const probe = new Queue('index', redis)
  const events = new QueueEvents('index', redis)
  const embedder = createEmbedder()
  const worker = new RagWorker(pool, embedder)
  const failedInDatabase = createGate()
  const published = createGate()
  const deliveries: { id: string }[] = []

  const app = await Test.createTestingModule({ imports: [
    RagModule.register({
      pool, embedder, indexing: defaultIndexing,
      queue: { type: 'bullmq', name: 'index', url, prefix, attempts: 1 },
    }),
  ] }).overrideProvider(RagWorker).useValue({
    async process(job: { id: string }) {
      deliveries.push(job)
      try {
        await worker.process(job)
      } catch (error) {
        // The failed state is committed. Hold the worker before BullMQ sees the error.
        await failedInDatabase.wait()
        throw error
      }
      await published.wait()
    },
  }).compile()

  try {
    await events.waitUntilReady()
    await app.init()
    const rag = app.get(RagService)
    const target = doc('tenant', 'manuals')
    const request = { scope: scope('tenant', ['manuals']), ...input(target, 1, 'Refund policy') }
    embedder.failNext()
    const first = await rag.upsertDocument(request)
    await failedInDatabase.entered
    assert.equal((await rag.getDocumentStatus({ ...target, scope: request.scope }))?.state, 'failed')
    const active = await probe.getJob(first.jobId)
    assert.ok(active)
    assert.equal(await active.getState(), 'active')

    // Freeze new deliveries so the number of surviving retries is directly observable.
    await probe.pause()
    const repeats = await Promise.all([rag.upsertDocument(request), rag.upsertDocument(request)])
    for (const repeat of repeats) assert.deepEqual(repeat, first)
    const failed = assert.rejects(active.waitUntilFinished(events, 5_000), /Injected document embedding failure/)
    failedInDatabase.release()
    await failed
    assert.equal(await probe.getJobCountByTypes('paused'), 1, 'exactly one replay survives final failure')
    await probe.resume()
    await published.entered
    assert.deepEqual(deliveries, [{ id: first.jobId }, { id: first.jobId }])
    assert.equal((await rag.getDocumentStatus({ ...target, scope: request.scope }))?.state, 'ready')
  } finally {
    failedInDatabase.release()
    published.release()
    await app.close()
    try {
      await probe.obliterate({ force: true })
    } finally {
      await Promise.all([events.close(), probe.close()])
    }
  }
})

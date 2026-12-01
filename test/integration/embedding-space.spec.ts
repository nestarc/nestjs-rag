import 'reflect-metadata'
import assert from 'node:assert/strict'
import test from 'node:test'
import { Test, type TestingModule } from '@nestjs/testing'
import { ManualQueue } from '../support/controls.ts'
import { createDatabase } from '../support/database.ts'
import { doc, input, scope } from '../support/data.ts'
import type { RagEmbedder } from '../../src/types.js'

test('active documents are searchable only with their embedding model and dimension', async t => {
  const packageName = '@nestarc/rag'
  const { RagModule, RagService, RagWorker, migrateRag }: typeof import('../../src/index.js') =
    await import(packageName)
  const apps: TestingModule[] = []
  t.after(async () => {
    for (const app of apps) await app.close()
  })
  const db = await createDatabase(t)
  await migrateRag(db.pool)
  const queue = new ManualQueue()
  const embedder: RagEmbedder = {
    async embedDocuments(texts, { dimensions }) {
      return texts.map(() => Array<number>(dimensions).fill(1))
    },
    async embedQuery(_query, { dimensions }) {
      return Array<number>(dimensions).fill(1)
    },
  }
  const grant = scope('A', ['support'])
  const spaces = [
    { model: 'first', dimensions: 2 },
    { model: 'second', dimensions: 2 },
    { model: 'first', dimensions: 3 },
  ]
  for (const space of spaces) {
    const indexing = { ...space, chunkSize: 80 }
    const app = await Test.createTestingModule({
      imports: [RagModule.register({ pool: db.pool, queue, embedder, indexing })],
    }).compile()
    apps.push(app)
    await app.init()
    const target = doc('A', 'support', `${space.model}-${space.dimensions}`)
    await app.get(RagService).upsertDocument({ ...input(target, 1, 'manual', { indexing }), scope: grant })
  }
  const processJob = (job: { id: string }) => apps[0].get(RagWorker).process(job)
  queue.bind(processJob, processJob)
  await queue.drain()

  for (const [i, space] of spaces.entries()) {
    const hits = await apps[i].get(RagService).retrieve({ scope: grant, query: 'manual', topK: 10 })
    assert.deepEqual(hits.map(hit => hit.sourceId), [`${space.model}-${space.dimensions}`])
  }
})

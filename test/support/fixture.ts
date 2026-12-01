import 'reflect-metadata'
import { access } from 'node:fs/promises'
import type { TestContext } from 'node:test'
import type { DynamicModule, Type } from '@nestjs/common'
import { Test, type TestingModule } from '@nestjs/testing'
import type { Pool } from 'pg'
import { createEmbedder, ManualQueue, type ManualJob } from './controls.ts'
import { createCommitControl, createDatabase, inspectDatabase, inspectPayload } from './database.ts'
import { defaultIndexing, type Indexing, type Target, type input } from './data.ts'

// The contract describes the consumer-facing behavior while the package is being
// built. All results below come from the actual module loaded by package name.
type Scoped = { scope?: unknown }
type Evidence = Target & {
  documentId: string
  revision: number
  text: string
  title: string
  location: { start: number; end: number }
}
type DocumentStatus = {
  state: 'pending' | 'processing' | 'failed' | 'ready'
  documentId: string
  jobId: string
  revision: number
  indexing: Indexing
}
interface Rag {
  upsertDocument(request: Scoped & ReturnType<typeof input>): Promise<{ documentId: string; jobId: string }>
  retrieve(request: Scoped & { query: string; topK: number }): Promise<Evidence[]>
  getDocumentStatus(request: Scoped & Target): Promise<DocumentStatus | null>
  deleteDocument(request: Scoped & Target): Promise<unknown>
}
interface RagPackage {
  migrateRag(pool: Pool): Promise<void>
  RagModule: { register(options: {
    pool: Pool
    queue: ManualQueue
    embedder: ReturnType<typeof createEmbedder>
    indexing: Indexing
  }): DynamicModule }
  RagService: Type<Rag>
  RagWorker: Type<{ process(job: ManualJob): Promise<void> }>
}

async function loadRag(): Promise<RagPackage> {
  const name = '@nestarc/rag'
  const entry = new URL(import.meta.resolve(name))
  try {
    await access(entry)
  } catch (error) {
    throw new Error('The @nestarc/rag package entry dist/index.js is missing. Build the implementation before running the acceptance suite.', { cause: error })
  }
  return import(name)
}

export async function createFixture(t: TestContext) {
  const product = await loadRag()
  const apps: TestingModule[] = []
  // Close Nest contexts before the DB fixture disposes the pools they borrow.
  t.after(async () => {
    for (const app of apps.reverse()) await app.close()
  })
  const db = await createDatabase(t)
  await product.migrateRag(db.pool)
  const queue = new ManualQueue()
  const embedder = createEmbedder()

  async function startApp(pool: Pool) {
    const app = await Test.createTestingModule({
      imports: [product.RagModule.register({ pool, queue, embedder, indexing: defaultIndexing })],
    }).compile()
    apps.push(app)
    return app.init()
  }

  const primaryWorkerPool = db.newPool()
  const activation = createCommitControl(primaryWorkerPool)
  const api = await startApp(db.pool)
  const peer = await startApp(db.newPool())
  const primaryWorker = (await startApp(primaryWorkerPool)).get(product.RagWorker)
  const secondaryWorker = peer.get(product.RagWorker)
  queue.bind(job => primaryWorker.process(job), job => secondaryWorker.process(job))

  return {
    rag: api.get(product.RagService),
    peer: peer.get(product.RagService),
    queue,
    embedder,
    activation,
    inspect: {
      payload: (target: Target) => inspectPayload(db.pool, target),
      snapshot: async () => ({ database: await inspectDatabase(db.pool), queue: queue.snapshot() }),
    },
  }
}

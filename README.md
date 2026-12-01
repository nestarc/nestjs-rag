# nestjs-rag

`@nestarc/rag` adds tenant-scoped document retrieval to an existing NestJS app. It indexes text and Markdown in PostgreSQL with pgvector and returns passages with their source revision and location.

## Register the module

From this checkout, run `nvm install`, `npm ci`, and `npm pack` to build a tarball for installation in a NestJS 11 app. The app supplies a `pg.Pool` and a `RagEmbedder` implementing `embedDocuments(texts, indexing)` and `embedQuery(query, indexing)`. Both methods must use the requested model and return nonzero vectors of the configured dimension.

Install pgvector on the database server. Run `await migrateRag(migrationPool)` from `@nestarc/rag` in your deployment migration step, with privileges to enable the `vector` extension and create tables in the target schema. Set the migration and application pools' search paths to the target schema followed by the extension schema (normally `public`).

```ts
import { Module } from '@nestjs/common'
import { RagModule } from '@nestarc/rag'
import { pool, embedder, redisUrl } from './infrastructure.js'

@Module({
  imports: [RagModule.register({
    pool,
    embedder,
    indexing: { model: 'manuals-v1', dimensions: 768, chunkSize: 1000 },
    queue: { type: 'bullmq', url: redisUrl, prefix: 'manuals', name: 'index', attempts: 3 },
  })],
})
export class KnowledgeModule {}
```

Set the model identifier and dimensions to match your embedder. For this configuration install the BullMQ 5 peer dependency. Nest starts the BullMQ worker at application bootstrap. Processes sharing a Redis queue name and prefix must use the same database, schema, and embedding configuration. The app owns the PostgreSQL pool and closes it on shutdown.

## Index a document and retrieve evidence

Inject `RagService` into a provider. Derive each `RagScope` on the server from the authenticated principal's tenant, allowed knowledge base IDs, and write permission. The module applies that scope to status, search, writes, and deletes. Recalculate the scope when permissions change.

```ts
// writeScope comes from the host application's authorization check.
const target = { tenantId: writeScope.tenantId, knowledgeBaseId: 'support', sourceId: 'manual/refund' }
const submission = await rag.upsertDocument({
  ...target, scope: writeScope, revision: 1, format: 'markdown',
  title: 'Refund policy', text: 'Customers can request a refund within 14 days.',
})

// Poll from the app using the caller's current read scope.
const status = await rag.getDocumentStatus({ ...target, scope: readScope })
if (status?.jobId === submission.jobId && status.state === 'ready') {
  const evidence = await rag.retrieve({ scope: readScope, query: 'When can I request a refund?', topK: 5 })
  // Each hit includes documentId, sourceId, revision, title, text and location.
  // Pass the passages to your answer generator and retain their source references.
}
```

The [answer generation example](examples/answer-question.mjs) passes the retrieved passages to a host-provided generator and returns the evidence references alongside its answer.

- **Updates.** A document is identified by tenant, knowledge base, and source ID. Increase the source revision when changing its title, format, or body. Submitting the latest revision again with identical content and current settings returns the same job ID. Older revisions and conflicting edits raise `REVISION_CONFLICT`.
- **Visibility.** Status describes the latest submitted version and can be `pending`, `processing`, `ready`, or `failed`. While a newer version is indexing, search can still return the previous active version. All chunks of the new version become visible in a single transaction.
- **Reindexing.** Submit the same source revision with new `indexing` settings to create another indexing job. For a given revision, the last settings submitted win, including a switch back to an earlier configuration. Search ranks compatible active chunks by cosine distance within the caller's scope. The model identifier and dimensions must match the query embedder. Each hit's `location.start` and `location.end` are UTF-16 offsets suitable for `originalText.slice(start, end)`.
- **Deletion.** `await rag.deleteDocument({ ...target, scope: writeScope })` removes the document, its stored revisions, chunks, and vectors. A delayed job for a deleted version cannot republish it. Earlier revisions stay in storage until the document is deleted.
- **Delivery.** PostgreSQL records the new version before enqueueing. If dispatch fails or a job exhausts its attempts, submit the same input to dispatch that version ID again. A custom `RagQueue` implements `enqueue({ id }, retryFailed?)` and delivers `{ id }` to the Nest-injected `RagWorker` instance's `process` method. When `retryFailed` is true, ensure the retry survives even if the queue is still acknowledging a failed attempt. The host queue controls durable delivery and retries.

## Running the acceptance tests

The development runtime is Node.js 24.23.0 LTS. Run `nvm install` in the repository to select the version from `.nvmrc`, then install dependencies with `npm ci`. Run `npm run typecheck` and `npm run test:harness` to check the test code and its queue and embedding controls.

The 16 acceptance cases cover permissions (S01–S04), document lifecycle (D01–D05), worker races (R01–R05), and packed-package consumers (E01–E02). Regression tests also exercise queue recovery, Unicode chunk boundaries, and isolation between embedding models.

Run the full suite against disposable PostgreSQL/pgvector and Redis services. `npm test` builds the package before running the tests.

```sh
npm run test:services:up
export RAG_TEST_DATABASE_URL=postgres://rag_test:rag_test@127.0.0.1:55432/rag_test
export RAG_TEST_REDIS_URL=redis://127.0.0.1:56379
npm test
npm run test:services:down
```

Each database test migrates its own PostgreSQL schema. Integration tests deliver work to the Nest worker through a manual queue. E2E tests install the npm tarball in a temporary app and observe real BullMQ deliveries. Both use deterministic embeddings.

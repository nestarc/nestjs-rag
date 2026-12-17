# @nestarc/rag — Multi-tenant RAG for NestJS

`@nestarc/rag` handles document indexing and retrieval for retrieval-augmented generation (RAG) in NestJS. It stores text and Markdown in PostgreSQL and uses pgvector to search the knowledge bases the current user can read. Each result includes the source document, revision, and exact passage so your application can cite it in a generated answer.

[Run your first search](#quickstart-for-tenant-scoped-search) · [Add to a NestJS app](#add-to-an-existing-nestjs-app) · [Troubleshooting](#troubleshooting)

**Integrating with a coding agent?** Give it the [agent adoption guide](AGENTS.md) to check your project's dependencies, wire in its authorization policy, and verify tenant isolation. The [agent documentation index](llms.txt) links to the setup and examples shipped with the package.

## Quickstart for tenant-scoped search

Acme and Orbit both have a document called `manual/refund`. Acme allows refunds for 14 days and Orbit allows 30. The example asks the same question under each tenant's permissions so you can see exactly what each customer would retrieve.

Start in the root of this checkout. You'll need Docker with Compose and Node.js 24.23.0. If you use nvm, run `nvm install` here to select that version. The example uses a small local keyword embedder and needs no model download or API key.

```sh
npm ci
npm run build
npm run test:services:up
node examples/quickstart.mjs
```

The search returns one passage for each tenant.

```text
Acme | manual/refund | revision 1 | Refunds are available for 14 days.
Orbit | manual/refund | revision 1 | Refunds are available for 30 days.
```

The example starts a Nest application, submits both documents, waits for BullMQ to finish indexing, then searches PostgreSQL using each tenant's read scope. You can run it again while the services are up. [Read the runnable example](examples/quickstart.mjs)

When you're done, run `npm run test:services:down` to remove the disposable PostgreSQL and Redis containers and their demo data.

## Add to an existing NestJS app

### Install the package

From this checkout, run `npm ci` and `npm pack`. The second command builds the package and prints the tarball name. In your NestJS 11 application, install that file alongside the PostgreSQL driver and BullMQ. Replace the example path with the one on your machine.

```sh
npm install /path/to/nestjs-rag/nestarc-rag-0.1.1.tgz pg@8 'bullmq@^5.76.2'
```

### Configure PostgreSQL, embeddings, and background indexing

1. Install pgvector on your PostgreSQL server. In your deployment migration, import `migrateRag` from `@nestarc/rag` and run `await migrateRag(migrationPool)`. The migration role needs permission to enable the `vector` extension and create tables. If you use a dedicated schema, set both pools' search paths to that schema followed by the extension schema (usually `public`).
2. Supply a `RagEmbedder` for your embedding model. Its `embedDocuments(texts, indexing)` method returns one vector per input passage, in order. Its `embedQuery(query, indexing)` method returns one vector for the question. Use the same model for both and return finite, nonzero vectors of the configured dimension.
3. Register the module with your application's `pg.Pool`, embedder, and Redis URL. The function below returns a module you can add to your Nest module's `imports`. Set `model` and `dimensions` to match your embedder.

```ts
import { RagModule, type RagEmbedder } from '@nestarc/rag'
import type { Pool } from 'pg'

export function knowledgeSearch(pool: Pool, embedder: RagEmbedder, redisUrl: string) {
  return RagModule.register({
    pool,
    embedder,
    indexing: { model: 'manuals-v1', dimensions: 768, chunkSize: 1000 },
    queue: { type: 'bullmq', url: redisUrl, name: 'index', prefix: 'manuals', attempts: 3 },
  })
}
```

Nest starts the BullMQ worker at application bootstrap. Processes sharing a Redis queue name and prefix must use the same database, schema, and embedding configuration. Your application owns the PostgreSQL pool and closes it on shutdown.

On PostgreSQL 14 and later, run `migrateRag` as the RAG table owner when upgrading an existing installation. It creates and collects statistics on embedding model and vector dimensions so PostgreSQL can estimate how many passages match a search. It samples existing data when it creates each statistics object. Subsequent refreshes use PostgreSQL's regular `ANALYZE` or autoanalyze.

### Index a document and search it

Inject `RagService` into your Nest provider as `rag`. For every call, build a `RagScope` on the server from the authenticated user's tenant, granted knowledge base IDs, and write permission. For example, an Acme reader might receive `{ tenantId: 'acme', knowledgeBaseIds: ['support'], writable: false }`. Only grant `writable: true` after authorizing an edit.

In a write handler, submit the document using the writer's scope.

```ts
const target = { tenantId: writeScope.tenantId, knowledgeBaseId: 'support', sourceId: 'manual/refund' }
const submission = await rag.upsertDocument({
  ...target,
  scope: writeScope,
  revision: 1,
  title: 'Refund policy',
  format: 'text',
  text: 'Refunds are available for 14 days.',
})
```

Indexing runs in the background. To show progress, call `rag.getDocumentStatus({ ...target, scope: readScope })`. It reports the **latest submission**. To confirm this particular update is searchable, check that its `jobId` matches `submission.jobId` and its state is `ready`. The [quickstart](examples/quickstart.mjs) shows how to wait with a timeout.

BullMQ reports `pending` while a job awaits delivery or an automatic retry and `processing` during an attempt. An unrecoverable error or an exhausted attempt budget leaves the job `failed`. Resubmitting a failed version returns the same job ID. Once the queue accepts the retry, the status returns to `pending` unless the worker has already advanced it.

In a search handler, pass the reader's current scope with the question.

```ts
const hits = await rag.retrieve({
  scope: readScope,
  query: 'How long do I have to request a refund?',
  topK: 5,
})
```

Each hit contains `text`, `title`, `tenantId`, `knowledgeBaseId`, `documentId`, `sourceId`, `revision`, and `location`. To highlight a citation, use `originalText.slice(location.start, location.end)` on that source revision. To generate an answer, pass the retrieved passages to your language model and return the source references alongside it. [See the answer generation example](examples/answer-question.mjs)

## Document updates, reindexing, and deletion

| When you need to… | What to do |
| --- | --- |
| Edit a document | Keep its tenant, knowledge base, and source ID. Increase `revision` when the title, format, or body changes. The previous active revision stays searchable until the replacement is ready. |
| Retry a submission | Resubmit the latest revision with identical content and indexing settings. You get the same job ID, including after a queue dispatch error. Older revisions or different content at the same revision raise `REVISION_CONFLICT`. |
| Change the embedding model or chunk size | Resubmit the same source revision with new `indexing` settings. The last settings submitted for that revision win. Retrieval compares only active chunks matching the query model and dimensions. |
| Delete a source | Call `await rag.deleteDocument({ ...target, scope: writeScope })`. This removes the document and its stored revisions, chunks, and vectors. A delayed job cannot restore it. |

To use your own queue, pass a `RagQueue` to `RagModule.register`. Implement `enqueue({ id }, retryFailed?)` and deliver each job to the worker with `app.get(RagWorker).process({ id })`. Your adapter owns durable delivery and retries. When `retryFailed` is true, preserve that retry even if the queue is still acknowledging the failed attempt.

By default, a custom worker delivery that throws records `failed`. If your queue automatically retries, call `worker.process({ id }, willRetry)` with a synchronous predicate that returns `true` only when the queue will retry that error. The worker records `pending` in that case and still throws the error to the queue.

## Troubleshooting

| Symptom | What to check |
| --- | --- |
| The example cannot import `dist/index.js` | Run `npm run build` from the checkout before starting the example. |
| PostgreSQL or Redis refuses the connection | Run `npm run test:services:up` with Docker running. The demo uses local ports `55432` for PostgreSQL and `56379` for Redis. |
| `SCOPE_REQUIRED` or `FORBIDDEN` | Supply a server-derived scope. Check that the target tenant and knowledge base are granted and that writes have `writable: true`. |
| The first search returns `[]` | Check that the submitted job is `ready`, the reader has access to its knowledge base, and the query model and dimensions match the index. |
| Indexing reports `failed` | Look up `rag.indexing.failed` by `jobId` in the Nest logs. BullMQ logs a warning for each retryable failure and an error for the last failure, with `attempt`, `attempts`, and `code`. For `INVALID_EMBEDDING`, verify the vector count, dimensions, and values. For `INDEXING_FAILED`, check your application diagnostics. Resubmit the same document after fixing the cause. |

## Run the tests

From this checkout, run `npm run typecheck` and `npm run test:harness` for the TypeScript and test harness checks. For the full suite, use the disposable PostgreSQL/pgvector and Redis services.

```sh
npm run test:services:up
export RAG_TEST_DATABASE_URL=postgres://rag_test:rag_test@127.0.0.1:55432/rag_test
export RAG_TEST_REDIS_URL=redis://127.0.0.1:56379
npm test
npm run test:services:down
```

The integration tests exercise tenant permissions, document revisions, and worker races. The end-to-end tests install the packed tarball in a temporary NestJS application and index documents through BullMQ.

[Changelog](CHANGELOG.md) · [Release process](https://github.com/nestarc/nestjs-rag/blob/main/RELEASING.md) · [MIT license](LICENSE)

# nestjs-rag
RAG module for NestJS with tenant-scoped retrieval, versioned indexing, and document lifecycle management.

## Running the acceptance tests

The development runtime is Node.js 24.23.0 LTS. Run `nvm install` in the repository to select the version from `.nvmrc`, then install dependencies with `npm ci`. Run `npm run typecheck` and `npm run test:harness` to check the test code and its queue and embedding controls.

The 16 acceptance cases cover permissions (S01–S04), document lifecycle (D01–D05), worker races (R01–R05), and packed-package consumers (E01–E02). They load the real package through `dist/index.js`. Until an implementation is built there, `npm test` reports a missing package entry.

With the implementation built, run the full suite against disposable PostgreSQL/pgvector and Redis services:

```sh
npm run test:services:up
export RAG_TEST_DATABASE_URL=postgres://rag_test:rag_test@127.0.0.1:55432/rag_test
export RAG_TEST_REDIS_URL=redis://127.0.0.1:56379
npm test
npm run test:services:down
```

Each case migrates its own PostgreSQL schema. Integration tests deliver work to the Nest worker through a manual queue. E2E tests install the npm tarball in a temporary app and observe real BullMQ deliveries. Both use deterministic embeddings. The local database user owns the test schema; an implementation that relies on PostgreSQL row-level security also needs coverage using its production application role.

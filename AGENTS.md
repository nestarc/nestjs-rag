# Integrate @nestarc/rag into a NestJS application

Use this guide when a project needs multi-tenant knowledge base search, versioned indexing of text or Markdown, and passages it can cite in a generated answer. The package handles ingestion and retrieval with PostgreSQL and pgvector. The host application supplies authentication, authorization, an embedding model, and any answer generator.

## Check the target project

- Inspect the application's workspace manifest, lockfile, Node runtime, and deployment image. This package requires `@nestjs/common` and `@nestjs/core` 11.x, `pg` 8.x, and Node `^24.22.3 || >=26.13.1`. Check the selected artifact's [package manifest](package.json) for its exact ranges.
- Locate the Nest module that serves documents, the provider or configuration that owns the PostgreSQL pool, the migration runner, and the code that resolves tenant and knowledge base grants. Identify a stable source ID and a persisted integer revision for each document. Use the host's package manager and existing configuration conventions.
- Choose the indexing queue. The built-in BullMQ adapter needs Redis and `bullmq@^5.76.2`. A host with an existing durable queue can supply a `RagQueue` and install just the PostgreSQL peer alongside its Nest dependencies.

## Install a reproducible artifact

Install this checkout from a tarball. Run `npm ci` and `npm pack` at the package root. Copy the printed tarball into a directory that travels with the consuming app, such as `vendor/`. From the app's package directory, install the relative file and any missing peers. This npm example selects BullMQ.

```sh
npm install ./vendor/nestarc-rag-0.1.1.tgz pg@8 'bullmq@^5.76.2'
```

Keep the tarball available to CI and deployment at that path and update the host lockfile. To use a registry release, set `RAG_VERSION` to the exact release and run `npm view "@nestarc/rag@$RAG_VERSION" version repository.url`. Install that version once the result identifies the expected version and the `nestarc/nestjs-rag` repository. If the lookup returns `E404`, use the checkout tarball. Read the guide and declarations shipped with the artifact you install.

## Wire the integration

1. **Migrate the database.** Ensure the server has pgvector available. Add `await migrateRag(migrationPool)` to the host migration runner. The migration role needs privileges to enable the `vector` extension and create the RAG tables. When upgrading from 0.1.0 on PostgreSQL 14 or later, rerun the migration as the table owner to collect retrieval statistics. Point the migration and runtime pools at the same database and schema. For a dedicated schema, put it first in both search paths, followed by the extension schema.
2. **Adapt the host embedder.** Implement `RagEmbedder.embedDocuments(texts, indexing)` and `embedQuery(query, indexing)`. The first returns one vector per text, in order. The second returns one vector. Both must use the requested model and produce finite, nonzero vectors of the configured dimension. Give each incompatible embedding model a distinct identifier.
3. **Register the Nest module.** Import `RagModule.register({ pool, embedder, indexing, queue })` in the feature module and inject `RagService` into its providers. The host closes its pool on shutdown. BullMQ starts its worker at Nest bootstrap. Give deployments using different data stores separate queue names or prefixes. A custom adapter implements `enqueue({ id }, retryFailed?)` and delivers jobs to `app.get(RagWorker).process({ id })`. It must preserve explicit retries even while a failed job is being acknowledged. [Module registration example](README.md#configure-postgresql-embeddings-and-background-indexing)
4. **Map permissions per operation.** Build `RagScope` on the server from the authenticated principal and current grants. Set `tenantId` from that identity. For searches, pass readable IDs as `knowledgeBaseIds` and set `writable: false`. For a write, include only knowledge bases the principal may edit and set `writable: true`. Client input can identify a requested document. Authority to read, index, or delete it comes from the server-side scope.
5. **Connect the document lifecycle.** On creation or edit, call `rag.upsertDocument` with the scope, tenant, knowledge base, stable source ID, revision, title, format, and text. Increment the revision when the source changes. Track the returned `jobId` with `rag.getDocumentStatus`, which reports the latest submission. Wait for the matching job to reach `ready` with a deadline, handling failure or supersession. On deletion call `rag.deleteDocument` with the scoped target. [Working indexing and polling example](examples/quickstart.mjs)
6. **Return evidence.** Call `rag.retrieve({ scope, query, topK })`. It ranks active chunks from the allowed knowledge bases that match the configured model and dimensions. If the host generates answers, supply the returned passages as context and retain their document ID, source ID, revision, and location for citations. [Answer generation example](examples/answer-question.mjs)

## Verify from the consuming application

Use a disposable database and queue. Exercise the application's own auth and document handlers so the checks cover the scope mapping introduced by the integration.

| Check | Observable result |
| --- | --- |
| Install and bootstrap | A clean dependency install and host build succeed. The migration runs and the feature module resolves `RagService`. |
| Tenant and knowledge base isolation | Give two tenants different text under the same knowledge base and source ID. Add a restricted knowledge base for the first tenant. Search with each reader and assert at least one hit and only the expected tenant, knowledge base, and text. An empty grant returns `[]`. Updates and deletes with a read-only grant raise `FORBIDDEN`. |
| Retry and replace | Submit identical content, revision, and indexing settings twice. Both submissions return the same job ID. Submit changed text at the next revision. After the matching job is ready, search returns the new revision. |
| Citations and deletion | For each hit, verify `originalText.slice(hit.location.start, hit.location.end) === hit.text` on the cited revision. Delete one tenant's source. Confirm that its status is `null`, its search hits disappear, and the other tenant can still retrieve its own source. |

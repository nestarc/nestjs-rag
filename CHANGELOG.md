# Changelog

## 0.1.1 — 2026-12-17

### Fixed

- Indexing validates every chunk against the stored dimensions, even if an embedder modifies its options or skips an array entry. Invalid batches leave the previous revision searchable.
- BullMQ reports `pending` between automatic attempts and `failed` when retries stop. An accepted retry of a failed submission keeps its job ID and clears the old failure without overwriting a newer attempt's result.

### Operations

- The BullMQ worker logs the indexing job ID, attempt count, and error code for each failed attempt. It omits document text and host exception messages from these logs.
- On PostgreSQL 14 and later, `migrateRag` installs planner statistics for the embedding model, configured dimensions, and stored vector dimensions used in retrieval. Rerun the migration on existing databases to collect them.

## 0.1.0 — 2026-12-01

### Added

- NestJS applications can index text and Markdown in PostgreSQL with pgvector. Retrieval searches only the caller's tenant and granted knowledge bases. Each matching passage includes the source ID, revision, and offsets in the original text for citations.
- Documents support revision tracking, reindexing, and deletion. The previous revision stays searchable while a replacement is being indexed. Deleting a document removes its stored revisions and prevents delayed indexing jobs from restoring it.
- Background indexing supports BullMQ with Redis or an application-provided queue. Applications can check a document's latest indexing status and retry an identical failed submission with the same job ID.
- A [two-tenant quickstart](README.md#quickstart-for-tenant-scoped-search) demonstrates retrieval with a local embedder. The [agent adoption guide](AGENTS.md) covers installation, NestJS integration, and checks for tenant isolation.

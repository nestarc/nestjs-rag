# Changelog

## Unreleased

- On PostgreSQL 14 and later, `migrateRag` installs planner statistics for the embedding model, configured dimensions, and stored vector dimensions used in retrieval. Rerun the migration on existing databases to collect them.

## 0.1.0 — 2026-12-01

### Added

- NestJS applications can index text and Markdown in PostgreSQL with pgvector. Retrieval searches only the caller's tenant and granted knowledge bases. Each matching passage includes the source ID, revision, and offsets in the original text for citations.
- Documents support revision tracking, reindexing, and deletion. The previous revision stays searchable while a replacement is being indexed. Deleting a document removes its stored revisions and prevents delayed indexing jobs from restoring it.
- Background indexing supports BullMQ with Redis or an application-provided queue. Applications can check a document's latest indexing status and retry an identical failed submission with the same job ID.
- A [two-tenant quickstart](README.md#quickstart-for-tenant-scoped-search) demonstrates retrieval with a local embedder. The [agent adoption guide](AGENTS.md) covers installation, NestJS integration, and checks for tenant isolation.

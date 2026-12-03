// Independent pg/pgvector implementation. The consumer supplies its durable job queue.
function fail(code, message) {
  throw Object.assign(new Error(message), { code })
}

function validString(value) {
  return typeof value === 'string' && value.isWellFormed() && !value.includes('\0')
}

function identifier(value) {
  return validString(value) && value.trim().length > 0
}

function scopeOf(input) {
  const scope = input?.scope
  if (!identifier(scope?.tenantId) || !Array.isArray(scope.knowledgeBaseIds) ||
      typeof scope.writable !== 'boolean' || !Array.from(scope.knowledgeBaseIds).every(identifier)) {
    fail('SCOPE_REQUIRED', 'A tenant and knowledge base grants are required')
  }
  return { tenantId: scope.tenantId, knowledgeBaseIds: [...scope.knowledgeBaseIds], writable: scope.writable }
}

function targetOf(input, write) {
  const scope = scopeOf(input)
  if (scope.tenantId !== input.tenantId || !scope.knowledgeBaseIds.includes(input.knowledgeBaseId) ||
      (write && !scope.writable)) fail('FORBIDDEN', 'Insufficient document grant')
  if (!identifier(input.sourceId)) fail('INVALID_INPUT', 'Missing source ID')
  return [input.tenantId, input.knowledgeBaseId, input.sourceId]
}

function indexingOptions(value) {
  if (!identifier(value?.model) || !Number.isInteger(value.dimensions) || value.dimensions < 1 ||
      value.dimensions > 16000 || !Number.isSafeInteger(value.chunkSize) || value.chunkSize < 1) {
    fail('INVALID_INPUT', 'Invalid model, dimensions, or chunk size')
  }
  return { model: value.model, dimensions: value.dimensions, chunkSize: value.chunkSize }
}

function vectorSql(vector, dimensions) {
  if (!Array.isArray(vector) || vector.length !== dimensions ||
      !Array.from(vector).every(n => typeof n === 'number' && Number.isFinite(Math.fround(n))) ||
      !vector.some(n => Math.fround(n) !== 0)) fail('INVALID_EMBEDDING', 'Invalid float32 embedding')
  return JSON.stringify(vector.map(Math.fround))
}

async function transaction(pool, work) {
  const db = await pool.connect()
  let discard = false
  try {
    await db.query('BEGIN')
    const result = await work(db)
    await db.query('COMMIT')
    return result
  } catch (error) {
    try { await db.query('ROLLBACK') } catch { discard = true }
    throw error
  } finally {
    db.release(discard)
  }
}

const identityPredicate = 'tenant_id = $1 AND knowledge_base_id = $2 AND source_id = $3'

async function migrate(pool) {
  await transaction(pool, async db => {
    await db.query("SELECT pg_advisory_xact_lock(hashtext('direct-rag-benchmark-migration'))")
    await db.query('CREATE EXTENSION IF NOT EXISTS vector WITH SCHEMA public')
    await db.query(`
      CREATE TABLE IF NOT EXISTS direct_documents (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(), tenant_id text NOT NULL,
        knowledge_base_id text NOT NULL, source_id text NOT NULL, latest_id uuid, active_id uuid,
        UNIQUE (tenant_id, knowledge_base_id, source_id)
      );
      CREATE TABLE IF NOT EXISTS direct_versions (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(), document_id uuid NOT NULL
          REFERENCES direct_documents(id) ON DELETE CASCADE, revision bigint NOT NULL CHECK (revision >= 0),
        title text NOT NULL, format text NOT NULL CHECK (format IN ('text','markdown')),
        body text NOT NULL, indexing jsonb NOT NULL,
        state text NOT NULL CHECK (state IN ('pending','processing','ready','failed'))
      );
      CREATE TABLE IF NOT EXISTS direct_chunks (
        version_id uuid NOT NULL REFERENCES direct_versions(id) ON DELETE CASCADE,
        start_offset integer NOT NULL CHECK (start_offset >= 0), end_offset integer NOT NULL CHECK (end_offset > start_offset),
        content text NOT NULL, embedding vector NOT NULL, PRIMARY KEY (version_id, start_offset)
      )`)
  })
}

export async function createDirect({ pool, embedder, indexing, queue }) {
  const defaults = indexingOptions(indexing)
  await migrate(pool)

  async function upsertDocument(input) {
    const target = targetOf(input, true)
    const { revision, title, text, format } = input
    if (!Number.isSafeInteger(revision) || revision < 0 || !validString(text) || !validString(title) ||
        !['text', 'markdown'].includes(format)) fail('INVALID_INPUT', 'Invalid document')
    const options = indexingOptions(input.indexing === undefined ? defaults : input.indexing)
    const job = await transaction(pool, async db => {
      const { rows: [doc] } = await db.query(`
        INSERT INTO direct_documents(tenant_id, knowledge_base_id, source_id) VALUES ($1,$2,$3)
        ON CONFLICT (tenant_id, knowledge_base_id, source_id) DO UPDATE SET source_id=excluded.source_id
        RETURNING id, latest_id`, target)
      if (doc.latest_id) {
        const { rows: [prev] } = await db.query(`
          SELECT revision, title, body, format, state, indexing=$2::jsonb AS same_options
          FROM direct_versions WHERE id=$1`, [doc.latest_id, options])
        const lastRevision = Number(prev.revision)
        if (revision < lastRevision || (revision === lastRevision &&
            (title !== prev.title || text !== prev.body || format !== prev.format))) {
          fail('REVISION_CONFLICT', 'Source revision conflict')
        }
        if (revision === lastRevision && prev.same_options) {
          return { documentId: doc.id, jobId: doc.latest_id, state: prev.state }
        }
      }
      const { rows: [v] } = await db.query(`
        INSERT INTO direct_versions(document_id,revision,title,format,body,indexing,state)
        VALUES ($1,$2,$3,$4,$5,$6,'pending') RETURNING id`, [doc.id, revision, title, format, text, options])
      await db.query('UPDATE direct_documents SET latest_id=$2 WHERE id=$1', [doc.id, v.id])
      return { documentId: doc.id, jobId: v.id, state: 'pending' }
    })
    if (job.state !== 'ready') await queue.enqueue({ id: job.jobId }, job.state === 'failed')
    return { documentId: job.documentId, jobId: job.jobId }
  }

  async function getDocumentStatus(input) {
    const { rows } = await pool.query(`
      SELECT d.id AS "documentId", v.id AS "jobId", v.revision::float8 AS revision, v.state, v.indexing
      FROM direct_documents d JOIN direct_versions v ON v.id=d.latest_id AND v.document_id=d.id
      WHERE ${identityPredicate}`, targetOf(input, false))
    return rows[0] ?? null
  }

  async function deleteDocument(input) {
    await pool.query(`DELETE FROM direct_documents WHERE ${identityPredicate}`, targetOf(input, true))
  }

  async function lockCurrent(db, id) {
    const { rows } = await db.query(`
      SELECT d.id FROM direct_documents d JOIN direct_versions v ON d.id=v.document_id
      WHERE v.id=$1 AND d.latest_id=v.id AND d.active_id IS DISTINCT FROM v.id FOR UPDATE OF d`, [id])
    return rows[0]?.id
  }

  async function process({ id }) {
    const version = await transaction(pool, async db => {
      if (!await lockCurrent(db, id)) return
      const { rows: [v] } = await db.query(`
        UPDATE direct_versions SET state='processing' WHERE id=$1 RETURNING body,indexing`, [id])
      return v
    })
    if (!version) return
    try {
      const { body, indexing: options } = version
      const chunks = []
      for (let start = 0; start < body.length;) {
        let end = Math.min(body.length, start + options.chunkSize)
        const code = body.charCodeAt(end)
        if (code >= 0xdc00 && code <= 0xdfff) end++
        chunks.push({ start, end, content: body.slice(start, end) })
        start = end
      }
      const batches = []
      for (let i = 0; i < chunks.length; i += 64) {
        const batch = chunks.slice(i, i + 64)
        const texts = batch.map(c => c.content)
        const vectors = await embedder.embedDocuments(texts, options)
        if (!Array.isArray(vectors) || vectors.length !== texts.length) {
          fail('INVALID_EMBEDDING', 'Wrong number of document embeddings')
        }
        batches.push([id, batch.map(c => c.start), batch.map(c => c.end), texts,
          Array.from(vectors, v => vectorSql(v, options.dimensions))])
      }
      await transaction(pool, async db => {
        const documentId = await lockCurrent(db, id)
        if (!documentId) return
        for (const params of batches) {
          await db.query(`INSERT INTO direct_chunks(version_id,start_offset,end_offset,content,embedding)
            SELECT $1,s,e,t,v::vector FROM unnest($2::int[], $3::int[], $4::text[], $5::text[]) AS b(s,e,t,v)`, params)
        }
        await db.query("UPDATE direct_versions SET state='ready' WHERE id=$1", [id])
        await db.query('UPDATE direct_documents SET active_id=$2 WHERE id=$1', [documentId, id])
      })
    } catch (error) {
      const stillCurrent = await transaction(pool, async db => {
        if (!await lockCurrent(db, id)) return false
        await db.query("UPDATE direct_versions SET state='failed' WHERE id=$1", [id])
        return true
      })
      if (stillCurrent) throw error
    }
  }

  async function retrieve(input) {
    const scope = scopeOf(input)
    const { query, topK } = input
    if (!identifier(query) || !Number.isSafeInteger(topK) || topK < 1) fail('INVALID_INPUT', 'Invalid search')
    if (!scope.knowledgeBaseIds.length) return []
    const vector = vectorSql(await embedder.embedQuery(query, defaults), defaults.dimensions)
    const { rows } = await pool.query(`
      SELECT d.id AS "documentId", d.tenant_id AS "tenantId", d.knowledge_base_id AS "knowledgeBaseId",
        d.source_id AS "sourceId", v.revision::float8 AS revision, v.title, c.content AS text,
        json_build_object('start',c.start_offset,'end',c.end_offset) AS location
      FROM direct_documents d JOIN direct_versions v ON v.id=d.active_id AND v.document_id=d.id
        JOIN direct_chunks c ON c.version_id=v.id
      WHERE d.tenant_id=$1 AND d.knowledge_base_id=ANY($2::text[]) AND v.indexing->>'model'=$3
        AND (v.indexing->>'dimensions')::integer=$4 AND vector_dims(c.embedding)=$4
      ORDER BY CASE WHEN vector_dims(c.embedding)=$4 THEN c.embedding <=> $5::vector END, d.id, c.start_offset
      LIMIT $6`, [scope.tenantId, scope.knowledgeBaseIds, defaults.model, defaults.dimensions, vector, topK])
    return rows
  }

  return { upsertDocument, getDocumentStatus, deleteDocument, retrieve, process, async close() {} }
}

import { createHash, randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { access, mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { cpus, platform, arch, totalmem } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { promisify } from 'node:util'
import { gunzipSync } from 'node:zlib'
import pg from 'pg'
import { startHost } from './host.mjs'
import { createEmbedders } from './embedder.mjs'
import { makeLoadGrants, makeLoadUpdate, runLoad, seedLoad } from './load.mjs'

// Use a disposable server with CREATEDB. Only random databases created by this process are dropped.
const here = import.meta.dirname
const full = process.argv.includes('--full')
const representative = process.argv.includes('--representative')
const resume = process.argv.includes('--resume')
const profileName = representative ? (full ? 'representative-full' : 'representative') : (full ? 'full' : 'short')
const out = resolve(process.env.BENCH_OUT ?? join(here, 'results', profileName))
const database = process.env.RAG_TEST_DATABASE_URL ?? 'postgres://rag_test:rag_test@127.0.0.1:55432/rag_test'
const redis = process.env.RAG_TEST_REDIS_URL ?? 'redis://127.0.0.1:56379'
process.env.BENCH_PACKAGE_ENTRY ??= join(here, '.runtime/consumer/node_modules/@nestarc/rag/dist/index.js')
const formalTiming = full || representative
const profile = { name: profileName, warmupSec: formalTiming ? 120 : 3, seconds: formalTiming ? 300 : 12,
  trials: full ? 5 : (representative ? 1 : 3) }
const sizes = representative ? [100_000] : [10_000, 100_000]
const { principals, queries } = makeLoadGrants()
const admin = new pg.Pool({ connectionString: database, max: 2, connectionTimeoutMillis: 5000 })
const execute = promisify(execFile)
const runId = 'ragbench_' + randomUUID().replaceAll('-', '').slice(0, 16)
const owned = new Set()
const templates = new Map()
const snapshots = {}
const loads = []
let outputLock

function schedule(count) {
  const cells = [5, 20, 50].map(rate => ({ count, rate, mixed: false, mode: 'replay' }))
  if (!full && count === 10_000) cells.push({ count, rate: 20, mixed: false, mode: 'live' })
  if (count === 100_000) cells.push({ count, rate: 20, mixed: true, mode: 'replay' },
    { count, rate: 20, mixed: false, mode: 'live' }, { count, rate: 20, mixed: true, mode: 'live' })
  const runs = []
  for (const [index, cell] of cells.entries()) {
    if (representative && cell.mode !== 'live') continue
    for (let trial = 1; trial <= profile.trials; trial++) {
      for (const variant of (index + trial) % 2 ? ['A','B'] : ['B','A']) runs.push({ ...cell, variant, trial })
    }
  }
  return runs
}
function rawName({ count, mode, mixed, rate, trial, variant }) {
  return [count, mode, mixed ? 'mixed' : 'search', rate, trial, variant].join('-') + '.jsonl.gz'
}
async function readOptionalJson(name) {
  try { return JSON.parse(await readFile(join(out, name), 'utf8')) } catch (err) {
    if (err.code === 'ENOENT') return null
    throw err
  }
}
async function restore(metadata) {
  const prior = await readOptionalJson('environment.json')
  const savedRows = await readOptionalJson('load-runs.json')
  const fixtures = await readOptionalJson('snapshots.json')
  if (!resume && (prior || savedRows || fixtures)) throw new Error('Output already contains a run. Use --resume or select a new BENCH_OUT.')
  if (!resume) return
  if (!prior) throw new Error('No environment checkpoint for --resume')
  for (const key of Object.keys(metadata).filter(k => k !== 'startedAt')) {
    if (JSON.stringify(metadata[key]) !== JSON.stringify(prior[key])) throw new Error('Checkpoint environment mismatch: ' + key)
  }
  metadata.startedAt = prior.startedAt
  Object.assign(snapshots, fixtures)
  const plan = new Set(sizes.flatMap(schedule).map(rawName))
  for (const row of savedRows ?? []) {
    const raw = rawName(row)
    if (!plan.delete(raw) || row.rawFile !== 'raw/' + raw || row.warmupSec !== profile.warmupSec ||
        row.seconds !== profile.seconds || !snapshots[row.variant.toLowerCase() + row.count]) {
      throw new Error('Unexpected checkpoint run: ' + raw)
    }
    const records = gunzipSync(await readFile(join(out, row.rawFile))).toString().trim().split('\n').map(JSON.parse)
    const measured = records.filter(r => r.phase === 'measure')
    const totals = { ok: 0, dropped: 0, error: 0, timeout: 0 }
    const latencies = []
    for (const r of measured) {
      if (!Object.hasOwn(totals, r.status)) throw new Error('Unknown HTTP outcome in ' + raw)
      totals[r.status]++
      if (r.status === 'ok') latencies.push(r.latencyMs)
    }
    latencies.sort((a,b) => a-b)
    const p95 = latencies.length ? latencies[Math.ceil(.95 * latencies.length) - 1] : null
    if (records.length !== row.rate * (profile.warmupSec + profile.seconds) || row.scheduled !== row.rate * profile.seconds ||
        measured.length !== row.scheduled || totals.ok !== row.success || totals.dropped !== row.dropped ||
        totals.error !== row.errors || totals.timeout !== row.timeouts || row.sent !== row.scheduled - row.dropped || p95 !== row.p95) {
      throw new Error('Checkpoint raw data mismatch: ' + raw)
    }
    loads.push(row)
  }
  console.log('Verified completed runs: ' + loads.length)
}

async function save(name, data) {
  const filename = join(out, name)
  await writeFile(filename + '.tmp', JSON.stringify(data, null, 2) + '\n')
  await rename(filename + '.tmp', filename)
}
async function createDb(name, template) {
  await admin.query('CREATE DATABASE ' + name + (template ? ' TEMPLATE ' + template : ''))
  owned.add(name)
}
async function dropDb(name) {
  if (!owned.has(name)) return
  await admin.query('DROP DATABASE ' + name)
  owned.delete(name)
}
function poolFor(name) {
  const url = new URL(database)
  url.pathname = '/' + name
  return new pg.Pool({ connectionString: url.href, max: 8, connectionTimeoutMillis: 5000 })
}
async function send(host, token, route, body) {
  const res = await fetch(new URL(route, host.url), { method: 'POST',
    headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    body: JSON.stringify(body), signal: AbortSignal.timeout(30_000) })
  const result = await res.json()
  if (!res.ok) throw new Error(JSON.stringify(result))
  return result
}
async function cpuMicros() {
  if (!process.env.BENCH_PG_CONTAINER) return null
  const { stdout } = await execute('docker', ['exec', process.env.BENCH_PG_CONTAINER, 'cat', '/sys/fs/cgroup/cpu.stat'])
  return Number(/^usage_usec (\d+)$/m.exec(stdout)[1])
}
async function checksum(path) {
  return createHash('sha256').update(await readFile(path)).digest('hex')
}
const models = await createEmbedders()
async function snapshot(variant, count) {
  const key = variant.toLowerCase() + count
  if (templates.has(key)) return templates.get(key)
  const name = runId + '_seed_' + key
  await createDb(name)
  const pool = poolFor(name)
  let host
  try {
    host = await startHost({ variant, pool, principals, indexing: models.indexing, embedder: models.live, redisUrl: redis, prefix: name })
    const { snapshotHash, groups, prototypes } = await seedLoad({ pool, variant, count, indexing: models.indexing, embedder: models.live })
    const regenerated = { snapshotHash, groups, prototypes, count }
    if (representative && variant === 'B') {
      const { rows } = await pool.query(`
        SELECT tablename, statistics_name, expr, n_distinct
        FROM pg_stats_ext_exprs
        WHERE schemaname = current_schema() AND statistics_schemaname = current_schema()
          AND ((tablename = 'rag_document_versions' AND statistics_name = 'rag_versions_embedding_space_stats')
            OR (tablename = 'rag_chunks' AND statistics_name = 'rag_chunks_embedding_dims_stats'))
        ORDER BY tablename, expr`)
      if (rows.length !== 3 || rows.some(row => row.n_distinct !== 1)) {
        throw new Error('Expected three populated model/dimension expressions for the single-model benchmark corpus')
      }
      await save('planner-statistics.json', rows)
    }
    if (snapshots[key] && JSON.stringify(regenerated) !== JSON.stringify(snapshots[key])) throw new Error('Resumed snapshot mismatch: ' + key)
    snapshots[key] = regenerated
    const other = snapshots[(variant === 'A' ? 'b' : 'a') + count]
    if (other && (snapshotHash !== other.snapshotHash || JSON.stringify(groups) !== JSON.stringify(other.groups))) {
      throw new Error('The two search variants have different load fixtures')
    }
    await save('snapshots.json', snapshots)
    templates.set(key, name)
    return name
  } finally {
    try { await host?.close() } finally { await pool.end() }
  }
}
async function runCell(cell, variant, trial) {
  const { count, rate, mode, mixed } = cell
  const template = await snapshot(variant, count)
  const name = runId + '_trial'
  await createDb(name, template)
  const pool = poolFor(name)
  let host
  try {
    host = await startHost({ variant, pool, principals, indexing: models.indexing, embedder: models[mode], redisUrl: redis, prefix: name })
    const raw = rawName({ ...cell, trial, variant })
    const update = mixed ? async index => {
      const { token, doc } = makeLoadUpdate(index, count)
      const before = performance.now()
      const submission = await send(host, token, '/upsert', doc)
      for (let i = 0; i < 200; i++) {
        const status = await send(host, token, '/status', { tenantId: doc.tenantId, knowledgeBaseId: doc.knowledgeBaseId, sourceId: doc.sourceId })
        if (status?.jobId !== submission.jobId || status.state === 'failed') throw new Error('Update failed or superseded')
        if (status.state === 'ready') return { readyMs: Math.round(performance.now() - before) }
        await sleep(50)
      }
      throw new Error('Timed out waiting for ready revision')
    } : undefined
    const cpuStart = await cpuMicros()
    const result = await runLoad({ url: host.url, queries, principals, rate, trial, ...profile, update, rawFile: join(out, 'raw', raw) })
    const cpuStop = await cpuMicros()
    await host.controls.waitIdle(60_000)
    const row = { ...cell, variant, ...result, rawFile: 'raw/' + basename(result.rawFile),
      pgContainerCpuSeconds: cpuStart == null ? null : (cpuStop - cpuStart) / 1e6 }
    loads.push(row)
    await save('load-runs.json', loads)
    console.log(JSON.stringify({ count, mode, mixed, rate, trial, variant, p95: row.p95,
      scheduled: row.scheduled, success: row.success, dropped: row.dropped, updates: row.updates.length }))
  } finally {
    try { await host?.close() } finally { try { await pool.end() } finally { await dropDb(name) } }
  }
}

try {
  await mkdir(out, { recursive: true })
  outputLock = await admin.connect()
  const { rows: [lock] } = await outputLock.query('SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS owned', ['ragbench:' + out])
  if (!lock.owned) throw new Error('Another benchmark process owns this output directory')
  const { rows: [db] } = await admin.query(`SELECT version() AS postgres, default_version AS pgvector
    FROM pg_available_extensions WHERE name='vector'`)
  const hashes = {}
  for (const source of ['../package-lock.json', '.runtime/nestarc-rag-0.1.0.tgz', 'run.mjs',
    'embedder.mjs', 'e5_worker.py', 'host.mjs', 'direct.mjs', 'package-adapter.mjs', 'load.mjs', 'load-worker.mjs']) {
    hashes[source] = await checksum(join(here, source))
  }
  const { stdout: commit } = await execute('git', ['rev-parse', 'HEAD'], { cwd: here })
  const metadata = { profile, modelInfo: models.modelInfo, indexing: models.indexing,
    startedAt: new Date().toISOString(), node: process.version, platform: platform(), arch: arch(),
    cpu: cpus()[0]?.model, logicalCpuCount: cpus().length, totalHostMemory: totalmem(), db, hashes,
    repositoryHead: commit.trim(), maxPool: 8, queueConcurrency: 2, traceRotationPerTrial: 73 }
  await restore(metadata)
  await save('environment.json', metadata)
  await models.primeQueries(queries)
  const completed = new Set(loads.map(rawName))
  for (const count of sizes) {
    const pending = schedule(count).filter(row => !completed.has(rawName(row)))
    if (!pending.length) continue
    for (const variant of ['A','B']) await snapshot(variant, count)
    if (process.env.BENCH_WAIT_QUALITY === '1') {
      const started = Date.now()
      while (!await access(join(out, 'quality.json')).then(() => true, () => false)) {
        if (Date.now() - started > 600_000) throw new Error('Quality scoring has not completed; run score.mjs first')
        await sleep(1000)
      }
    }
    for (const { variant, trial, ...cell } of pending) await runCell(cell, variant, trial)
    for (const variant of ['a','b']) await dropDb(templates.get(variant + count))
  }
  await save('environment.json', { ...metadata, finishedAt: new Date().toISOString() })
} finally {
  try { await models.close() } finally {
    try { for (const name of [...owned].reverse()) await dropDb(name) } finally {
      outputLock?.release(true)
      await admin.end()
    }
  }
}

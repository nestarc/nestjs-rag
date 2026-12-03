import { createWriteStream } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { dirname } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { setTimeout as sleep } from 'node:timers/promises'
import { parentPort, workerData } from 'node:worker_threads'
import { createGzip } from 'node:zlib'

const {
  url, principals = {}, queries, rate, warmupSec, seconds, trial = 1, rawFile,
  mixed, timeoutMs = 5000, maxInFlight = 256,
} = workerData
if (!(rate > 0 && seconds > 0 && warmupSec >= 0) || !queries.length || maxInFlight < 1) {
  throw new Error('Invalid load profile')
}
const now = () => performance.now()
const round = value => Math.round(value * 1000) / 1000
const route = new URL('/search', url)
const active = new Set()
const rows = []
const warmCount = Math.round(rate * warmupSec)
const planned = Math.round(rate * seconds)
const interval = 1000 / rate
const runStart = now()
const startedAt = new Date().toISOString()
const dueFor = i => i < warmCount ? i * interval : warmupSec * 1000 + (i - warmCount) * interval

function readTiming(headers, row) {
  for (const entry of (headers.get('server-timing') ?? '').split(',')) {
    const match = /^\s*(embed|pool|sql);dur=([\d.]+)/.exec(entry)
    if (match && Number.isFinite(Number(match[2]))) row[match[1] + 'Ms'] = Number(match[2])
  }
}

async function search(query, row) {
  const start = now()
  try {
    const response = await fetch(route, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${query.token}` },
      body: JSON.stringify({ query: query.query, topK: 5 }), signal: AbortSignal.timeout(timeoutMs),
    })
    const body = await response.text()
    row.latencyMs = round(now() - start)
    row.httpStatus = response.status
    readTiming(response.headers, row)
    if (!response.ok) throw new Error(`HTTP ${response.status}: ${body.slice(0, 160)}`)
    const hits = JSON.parse(body)
    if (!Array.isArray(hits) || hits.length > 5) throw new Error('Invalid evidence array')
    const grant = principals[query.token]
    if (grant && hits.some(hit => hit.tenantId !== grant.tenantId || !grant.knowledgeBaseIds.includes(hit.knowledgeBaseId))) {
      throw new Error('Evidence outside the requested scope')
    }
    row.status = 'ok'
    row.hits = hits.length
  } catch (error) {
    row.latencyMs ??= round(now() - start)
    row.status = ['AbortError', 'TimeoutError'].includes(error.name) ? 'timeout' : 'error'
    row.reason = String(error.message).slice(0, 240)
  }
}

let nextUpdate = 0
let nextQuery = 0
const duration = (warmupSec + seconds) * 1000
while (nextQuery < warmCount + planned || (mixed && nextUpdate * 2000 < duration)) {
  const atQuery = nextQuery < warmCount + planned ? dueFor(nextQuery) : Infinity
  const atUpdate = mixed && nextUpdate * 2000 < duration ? nextUpdate * 2000 : Infinity
  const wait = Math.min(atUpdate, atQuery) - (now() - runStart)
  if (wait > 0.25) {
    await sleep(Math.max(1, Math.floor(wait)))
    continue
  }
  if (atUpdate <= atQuery) {
    parentPort.postMessage({ kind: 'update', index: nextUpdate++, phase: atUpdate < warmupSec * 1000 ? 'warmup' : 'measure' })
    continue
  }
  const ordinal = nextQuery++
  const queryIndex = (ordinal + 73 * (trial - 1)) % queries.length
  const query = queries[queryIndex]
  const lag = now() - runStart - atQuery
  const row = {
    seq: ordinal, phase: ordinal < warmCount ? 'warmup' : 'measure', queryIndex,
    token: query.token, plannedMs: round(atQuery), dispatchLagMs: round(lag),
  }
  rows.push(row)
  if (lag >= interval || active.size >= maxInFlight) {
    row.status = 'dropped'
    row.reason = lag >= interval ? 'scheduler-lag' : 'inflight-limit'
    continue
  }
  const request = search(query, row)
  active.add(request)
  void request.then(() => active.delete(request))
}
await Promise.all(active)
const elapsedMs = now() - runStart

function percentiles(values) {
  values.sort((a, b) => a - b)
  const percentile = p => values.length ? values[Math.ceil(p * values.length) - 1] : null
  return { p50: percentile(.5), p95: percentile(.95), p99: percentile(.99) }
}
const measured = rows.filter(row => row.phase === 'measure')
const ok = measured.filter(row => row.status === 'ok')
const dropped = measured.filter(row => row.status === 'dropped').length
const errors = measured.filter(row => row.status === 'error').length
const timeouts = measured.filter(row => row.status === 'timeout').length
const n = measured.length
const components = Object.fromEntries(['embedMs', 'poolMs', 'sqlMs'].map(key => {
  const values = ok.map(row => row[key]).filter(Number.isFinite)
  return [key, { n: values.length, ...percentiles(values) }]
}))
if (rawFile) {
  await mkdir(dirname(rawFile), { recursive: true })
  const data = Readable.from((function* () { for (const row of rows) yield JSON.stringify(row) + '\n' })())
  const out = createWriteStream(rawFile)
  if (rawFile.endsWith('.gz')) await pipeline(data, createGzip(), out)
  else await pipeline(data, out)
}
parentPort.postMessage({ kind: 'result', summary: {
  startedAt, elapsedMs: round(elapsedMs), rate, warmupSec, seconds, trial, rawFile, scheduled: n,
  sent: n - dropped, success: ok.length, errors, timeouts, dropped, failureRate: (n - ok.length) / n,
  offeredRps: n / seconds, sentRps: (n - dropped) / seconds, successRps: ok.length / seconds,
  ...percentiles(ok.map(row => row.latencyMs)), components,
  dispatchLagMs: percentiles(measured.map(row => row.dispatchLagMs)),
  failedLatencyMs: percentiles(measured.filter(row => ['timeout', 'error'].includes(row.status)).map(row => row.latencyMs)),
} })

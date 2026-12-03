import 'reflect-metadata'
import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { setTimeout as sleep } from 'node:timers/promises'
import { Module } from '@nestjs/common'
import { NestFactory } from '@nestjs/core'
import { Queue, Worker } from 'bullmq'
import { createDirect } from './direct.mjs'
import { createPackage } from './package-adapter.mjs'

const routes = new Map([
  ['/upsert', 'upsertDocument'], ['/delete', 'deleteDocument'], ['/status', 'getDocumentStatus'],
  ['/search', 'retrieve'], ['/retrieve', 'retrieve'],
])
const status = {
  UNAUTHORIZED: 401, FORBIDDEN: 403, SCOPE_REQUIRED: 403, INVALID_INPUT: 400,
  REVISION_CONFLICT: 409, NOT_FOUND: 404, QUEUE_UNAVAILABLE: 503,
}
function error(code, message) {
  return Object.assign(new Error(message), { code })
}

async function createDirectHost(options) {
  class DirectModule {}
  Module({ providers: [{ provide: 'SEARCH', useFactory: () => createDirect(options) }] })(DirectModule)
  const app = await NestFactory.createApplicationContext(DirectModule, { logger: false, abortOnError: false })
  const service = app.get('SEARCH')
  return { service, process: job => service.process(job), close: () => app.close() }
}

// Only requests for which Server-Timing is collected pay for individual SQL and pool spans.
function measuredDependencies(pool, embedder, requests) {
  async function duration(key, fn) {
    const metrics = requests.getStore()
    if (!metrics) return fn()
    const start = performance.now()
    try { return await fn() } finally { metrics[key] += performance.now() - start }
  }
  async function connect() {
    if (!requests.getStore()) return pool.connect()
    const client = await duration('pool', () => pool.connect())
    return {
      query: (...args) => duration('sql', () => client.query(...args)),
      release: (...args) => client.release(...args),
    }
  }
  return {
    pool: {
      connect,
      async query(...args) {
        if (!requests.getStore()) return pool.query(...args)
        const client = await connect()
        let discard
        try { return await client.query(...args) } catch (cause) { discard = cause; throw cause }
        finally { client.release(discard) }
      },
    },
    embedder: {
      embedQuery: (...args) => duration('embed', () => embedder.embedQuery(...args)),
      embedDocuments: (...args) => embedder.embedDocuments(...args),
    },
  }
}

async function readBody(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > 16 * 1024 * 1024) throw error('INVALID_INPUT', 'Body exceeds 16 MiB')
    chunks.push(chunk)
  }
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    if (value && typeof value === 'object' && !Array.isArray(value)) return value
  } catch { /* invalid JSON */ }
  throw error('INVALID_INPUT', 'Expected a JSON object')
}

export async function startHost({ variant, pool, embedder, indexing, redisUrl, prefix, principals, timings = true }) {
  if (!['A', 'B'].includes(variant)) throw new TypeError('variant must be A or B')
  const requests = new AsyncLocalStorage()
  const identities = principals instanceof Map ? principals : new Map(Object.entries(principals))
  const queueName = 'support-' + randomUUID()
  const producer = new Queue(queueName, {
    prefix, connection: { url: redisUrl, enableOfflineQueue: false, maxRetriesPerRequest: 1, commandTimeout: 10_000 },
    defaultJobOptions: { attempts: 1, removeOnComplete: true, removeOnFail: true },
  })
  let failNext = false
  const queue = {
    async enqueue(job, retryFailed = false) {
      if (failNext) {
        failNext = false
        throw error('QUEUE_UNAVAILABLE', 'Injected queue dispatch failure')
      }
      await producer.add('index', job, {
        jobId: retryFailed ? undefined : job.id,
        deduplication: { id: job.id, keepLastIfActive: true },
      })
    },
  }

  let consumer, runtime, server
  async function waitForRedis(connection) {
    const controller = new AbortController()
    try {
      await Promise.race([
        connection.waitUntilReady(),
        sleep(10_000, undefined, { signal: controller.signal }).then(() => {
          throw error('QUEUE_UNAVAILABLE', 'Timed out connecting to the benchmark Redis instance')
        }),
      ])
    } finally { controller.abort() }
  }
  async function close() {
    try {
      if (server?.listening) await new Promise((resolve, reject) => server.close(e => e ? reject(e) : resolve()))
    } finally {
      try { await consumer?.close() } finally {
        try { await runtime?.close() } finally {
          try { if (consumer) await producer.obliterate({ force: true }) } finally { await producer.close() }
        }
      }
    }
  }
  try {
    await waitForRedis(producer)
    const dependencies = { ...measuredDependencies(pool, embedder, requests), indexing, queue }
    runtime = await (variant === 'B' ? createPackage(dependencies) : createDirectHost(dependencies))
    consumer = new Worker(queueName, job => runtime.process(job.data), {
      prefix, connection: { url: redisUrl }, concurrency: 2,
    })
    await waitForRedis(consumer)
    server = createServer(async (req, res) => {
      res.setHeader('Content-Type', 'application/json; charset=utf-8')
      try {
        const method = req.method === 'POST' && routes.get(req.url)
        if (!method) throw error('NOT_FOUND', 'Expected a benchmark POST route')
        const token = /^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1]
        const principal = identities.get(token)
        if (!principal) throw error('UNAUTHORIZED', 'Unknown bearer token')
        const body = await readBody(req)
        const write = method === 'upsertDocument' || method === 'deleteDocument'
        const scope = { ...principal, writable: write && principal.writable }
        const invoke = () => runtime.service[method]({ ...body, scope })
        const metrics = { embed: 0, pool: 0, sql: 0 }
        const trace = timings && method === 'retrieve'
        const result = trace ? await requests.run(metrics, invoke) : await invoke()
        if (trace) {
          res.setHeader('Server-Timing', Object.entries(metrics).map(([k, v]) => k + ';dur=' + v.toFixed(3)).join(', '))
        }
        res.end(JSON.stringify(result ?? null))
      } catch (cause) {
        res.statusCode = status[cause.code] ?? 500
        res.end(JSON.stringify({ code: cause.code ?? 'INTERNAL_ERROR', message: cause.message }))
      }
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    return {
      url: 'http://127.0.0.1:' + server.address().port, close,
      controls: {
        failEnqueueOnce() { failNext = true },
        redeliver: id => runtime.process({ id }),
        async waitIdle(timeoutMs = 15_000) {
          const deadline = Date.now() + timeoutMs
          do {
            const counts = await producer.getJobCounts('active', 'waiting', 'delayed', 'prioritized')
            if (!Object.values(counts).some(Boolean)) return
            await sleep(25)
          } while (Date.now() < deadline)
          throw new Error('Timed out waiting for the indexing queue to drain')
        },
      },
    }
  } catch (cause) {
    await close()
    throw cause
  }
}

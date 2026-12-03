import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'

const revision = '761b726dd34fb83930e26aab4e9ac3899aa1fa78'
const repository = 'Xenova/multilingual-e5-small'
const indexing = Object.freeze({
  model: repository + '@' + revision + ':int8:mean-l2',
  dimensions: 384,
  chunkSize: 800,
})

// The worker validates both input files before accepting requests. The benchmark
// never downloads weights or sends questions to a model provider at runtime.
export async function createEmbedders({
  python = process.env.BENCH_MODEL_PYTHON ?? '/tmp/nestarc-rag-e5-venv/bin/python',
  directory = process.env.BENCH_MODEL_DIR ?? '/tmp/nestarc-rag-e5-model',
} = {}) {
  const worker = fileURLToPath(new URL('./e5_worker.py', import.meta.url))
  const child = spawn(python, ['-u', worker, directory], { stdio: ['pipe', 'pipe', 'pipe'] })
  const ready = Promise.withResolvers()
  const pending = new Map()
  let stderr = ''
  let failure
  let nextId = 0
  child.stderr.setEncoding('utf8').on('data', value => { stderr = (stderr + value).slice(-8000) })
  function abort(error) {
    failure = error
    ready.reject(error)
    for (const request of pending.values()) request.reject(error)
    pending.clear()
  }
  child.on('error', abort)
  child.stdin.on('error', abort)
  const stopped = new Promise(resolve => child.once('close', (code, signal) => {
    abort(new Error('Embedding worker closed (' + (signal ?? code) + '). ' + stderr))
    resolve()
  }))
  const lines = createInterface({ input: child.stdout })
  lines.on('line', line => {
    try {
      const result = JSON.parse(line)
      if (result.ready) return ready.resolve(result.ready)
      const request = pending.get(result.id)
      if (!request) throw new Error('Unexpected embedding response ID')
      pending.delete(result.id)
      if (result.error) request.reject(new Error(result.error))
      else request.resolve(result.vectors)
    } catch (error) {
      abort(error)
      child.kill()
    }
  })
  const runtime = await ready.promise
  function encode(kind, texts, settings = indexing) {
    if (settings.model !== indexing.model || settings.dimensions !== indexing.dimensions) {
      throw new Error('The benchmark embedder received incompatible indexing settings')
    }
    if (failure) throw failure
    const id = nextId++
    const request = Promise.withResolvers()
    pending.set(id, request)
    child.stdin.write(JSON.stringify({ id, kind, texts }) + '\n')
    return request.promise
  }

  const live = {
    embedDocuments: (texts, settings) => encode('passage', texts, settings),
    embedQuery: async (query, settings) => (await encode('query', [query], settings))[0],
  }
  const queries = new Map()
  async function primeQueries(values) {
    const missing = [...new Set(values.map(value => typeof value === 'string' ? value : value.query))]
      .filter(query => !queries.has(query))
    for (let i = 0; i < missing.length; i += 32) {
      const batch = missing.slice(i, i + 32)
      const vectors = await encode('query', batch)
      batch.forEach((query, j) => queries.set(query, vectors[j]))
    }
  }
  const replay = {
    // Mixed runs still perform real document embedding when a policy changes.
    embedDocuments: live.embedDocuments,
    async embedQuery(query, settings = indexing) {
      if (settings.model !== indexing.model || settings.dimensions !== indexing.dimensions) {
        throw new Error('The replay cache received incompatible indexing settings')
      }
      if (!queries.has(query)) throw new Error('Missing replay vector. Call primeQueries before timing.')
      return queries.get(query)
    },
  }

  return {
    live, replay, indexing, primeQueries,
    modelInfo: { repository, revision, model: indexing.model, dimensions: indexing.dimensions,
      pooling: 'attention-mask mean, L2 normalized', runtime },
    async close() {
      child.stdin.end()
      await stopped
    },
  }
}

import { isDeepStrictEqual } from 'node:util'

function untilDeadline<T>(signal: Promise<T>, action: string) {
  return new Promise<T>((resolve, reject) => {
    const deadline = setTimeout(() => reject(new Error(`Timed out waiting for ${action}`)), 10_000)
    signal.then(value => {
      clearTimeout(deadline)
      resolve(value)
    }, error => {
      clearTimeout(deadline)
      reject(error)
    })
  })
}

export function createGate() {
  const arrival = Promise.withResolvers<void>()
  const outcome = Promise.withResolvers<Error | undefined>()
  return {
    get entered() { return untilDeadline(arrival.promise, 'worker to enter gate') },
    async wait() {
      arrival.resolve()
      const error = await untilDeadline(outcome.promise, 'test to release worker')
      if (error) throw error
    },
    release() { outcome.resolve(undefined) },
    fail() { outcome.resolve(new Error('Injected failure at worker gate')) },
  }
}

// All queries point along the first axis. Each document vector has unit length.
function vectorFor(text: string): number[] {
  if (text.includes('[hr]')) return [1, 0, 0]
  if (text.includes('[b]')) return [0.8, 0.6, 0]
  if (text.includes('[a]')) return [0.6, 0.8, 0]
  return [0, 1, 0]
}

export function createEmbedder() {
  let nextFailure = false
  let pause: { marker: string, gate: ReturnType<typeof createGate> } | undefined
  return {
    async embedQuery(_query: string): Promise<number[]> {
      return [1, 0, 0]
    },
    async embedDocuments(texts: string[]): Promise<number[][]> {
      const vectors: number[][] = []
      for (const text of texts) {
        if (nextFailure) {
          nextFailure = false
          throw new Error('Injected document embedding failure')
        }
        if (pause && text.includes(pause.marker)) {
          const { gate } = pause
          pause = undefined
          await gate.wait()
        }
        vectors.push(vectorFor(text))
      }
      return vectors
    },
    hold(marker: string) {
      if (!marker) throw new Error('A chunk marker is required')
      if (pause) throw new Error(`An embedding gate is already armed for ${pause.marker}`)
      const gate = createGate()
      pause = { marker, gate }
      return gate
    },
    failNext() { nextFailure = true },
  }
}

export type ManualJob = { id: string; [key: string]: unknown }
type Worker = (job: ManualJob) => Promise<unknown>

export class ManualQueue {
  private jobs = new Map<string, { job: ManualJob, pending: boolean }>()
  private primary?: Worker
  private secondary?: Worker

  bind(primary: Worker, secondary: Worker) {
    this.primary = primary
    this.secondary = secondary
  }

  async enqueue(job: ManualJob) {
    if (!job.id) throw new Error('The worker job must have a stable id')
    const existing = this.jobs.get(job.id)
    if (existing && !isDeepStrictEqual(existing.job, job)) {
      throw new Error(`Conflicting payloads for job ${job.id}`)
    }
    if (!existing) this.jobs.set(job.id, { job: structuredClone(job), pending: true })
    return job.id
  }

  private async dispatch(id: string, worker: Worker | undefined, acknowledge: boolean) {
    const record = this.jobs.get(id)
    if (!record) throw new Error(`No job was enqueued with id ${id}`)
    if (!worker) throw new Error('Bind production workers before delivering jobs')
    await worker(structuredClone(record.job))
    if (acknowledge) record.pending = false
  }

  deliver(id: string) { return this.dispatch(id, this.primary, true) }
  deliverWithoutAck(id: string) { return this.dispatch(id, this.primary, false) }
  redeliver(id: string) { return this.dispatch(id, this.secondary, true) }

  async drain() {
    for (const [id, record] of this.jobs) {
      if (record.pending) await this.deliver(id)
    }
  }

  snapshot() {
    return Array.from(this.jobs, ([id, record]) => ({ id, ...structuredClone(record) }))
      .sort((a, b) => a.id.localeCompare(b.id))
  }
}

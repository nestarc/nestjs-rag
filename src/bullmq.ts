import { Logger, type OnApplicationBootstrap, type OnModuleDestroy } from '@nestjs/common'
import { Queue, UnrecoverableError, Worker } from 'bullmq'
import { RagError, type BullQueueOptions, type RagJob, type RagQueue } from './types.js'
import type { RagWorker } from './worker.js'

const producerTimeoutMs = 10_000

// BullMQ also recognizes the error by name across module and realm boundaries.
function isUnrecoverable(error: unknown): boolean {
  return error instanceof UnrecoverableError ||
    (typeof error === 'object' && error !== null && 'name' in error && error.name === 'UnrecoverableError')
}

export class BullRagQueue implements RagQueue, OnApplicationBootstrap, OnModuleDestroy {
  private readonly producer: Queue<RagJob>
  private initialConnection: Promise<Error | undefined>
  private consumer?: Worker<RagJob>
  private readonly logger = new Logger(BullRagQueue.name)
  private readonly options: BullQueueOptions
  private readonly indexer: RagWorker

  constructor(options: BullQueueOptions, indexer: RagWorker) {
    const { name, prefix = 'bull', url, attempts = 3 } = options
    if (!/^rediss?:\/\//.test(url) || !URL.canParse(url) || !new URL(url).hostname) {
      throw new TypeError('BullMQ requires a redis:// or rediss:// URL with a hostname')
    }
    if (!Number.isSafeInteger(attempts) || attempts < 1) {
      throw new RangeError('BullMQ attempts must be a positive integer')
    }
    this.options = { ...options, prefix }
    this.indexer = indexer
    this.producer = new Queue<RagJob>(name, {
      prefix,
      connection: { url, enableOfflineQueue: false, maxRetriesPerRequest: 1, commandTimeout: producerTimeoutMs },
      defaultJobOptions: { attempts, removeOnComplete: true, removeOnFail: true },
    })
    // BullMQ waits indefinitely for its first connection even with the offline
    // queue disabled. Surface the first connection error while it reconnects.
    const firstAttempt = Promise.withResolvers<Error | undefined>()
    this.initialConnection = firstAttempt.promise
    const timeout = setTimeout(() => firstAttempt.resolve(new Error('Timed out connecting to the RAG indexing queue')), producerTimeoutMs)
    timeout.unref()
    void firstAttempt.promise.then(() => clearTimeout(timeout))
    this.producer.on('error', error => {
      firstAttempt.resolve(error)
      this.logger.error(error.message)
    })
    void this.producer.waitUntilReady().then(() => {
      this.initialConnection = Promise.resolve(undefined)
      firstAttempt.resolve(undefined)
    }, error => firstAttempt.resolve(error))
  }

  async enqueue(job: RagJob, retryFailed = false): Promise<void> {
    const unavailable = await this.initialConnection
    if (unavailable) throw unavailable
    // BullMQ checks a custom jobId *before* deduplication. A failed-version
    // replay needs a new delivery ID so it can survive an active job finishing.
    await this.producer.add('index', job, {
      jobId: retryFailed ? undefined : job.id,
      deduplication: { id: job.id, keepLastIfActive: true },
    })
  }

  onApplicationBootstrap(): void {
    const { name, prefix, url } = this.options
    this.consumer = new Worker<RagJob>(name, job => {
      // BullMQ increments attemptsMade after the processor throws. Use the producer's
      // per-job budget, including when workers have different deployment settings.
      const attemptsLeft = job.attemptsMade + 1 < (job.opts.attempts ?? 1)
      return this.indexer.process(job.data, error => attemptsLeft && !isUnrecoverable(error))
    }, { prefix, connection: { url } })
    this.consumer.on('failed', (job, error) => {
      // Host exceptions can include source content. Log only known diagnostics.
      const entry = {
        event: 'rag.indexing.failed',
        jobId: job?.data.id,
        attempt: job?.attemptsMade,
        attempts: job?.opts.attempts,
        code: error instanceof RagError ? error.code : 'INDEXING_FAILED',
      }
      if (job && job.finishedOn == null) this.logger.warn(entry)
      else this.logger.error(entry)
    })
    this.consumer.on('error', error => this.logger.error(error.message))
  }

  async onModuleDestroy(): Promise<void> {
    try {
      await this.consumer?.close()
    } finally {
      await this.producer.close()
    }
  }
}

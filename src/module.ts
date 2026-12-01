import { Module, type DynamicModule } from '@nestjs/common'
import { RagService } from './service.js'
import type { RagModuleOptions, RagQueue } from './types.js'
import { validateIndexing } from './validation.js'
import { RagWorker } from './worker.js'

const QUEUE = Symbol('RAG_QUEUE')

@Module({})
export class RagModule {
  static register(options: RagModuleOptions): DynamicModule {
    validateIndexing(options.indexing)
    const { pool, embedder, indexing, queue } = options
    return {
      module: RagModule,
      providers: [
        { provide: RagWorker, useFactory: () => new RagWorker(pool, embedder) },
        {
          provide: QUEUE,
          inject: [RagWorker],
          useFactory: async (worker: RagWorker): Promise<RagQueue> => {
            if ('enqueue' in queue) {
              // The host owns this adapter and its lifecycle.
              return { enqueue: (job, retryFailed) => queue.enqueue(job, retryFailed) }
            }
            if (queue.type !== 'bullmq') throw new TypeError('Unsupported RAG queue')
            const { BullRagQueue } = await import('./bullmq.js')
            return new BullRagQueue(queue, worker)
          },
        },
        {
          provide: RagService,
          inject: [QUEUE],
          useFactory: (adapter: RagQueue) => new RagService(pool, adapter, embedder, indexing),
        },
      ],
      exports: [RagService, RagWorker],
    }
  }
}

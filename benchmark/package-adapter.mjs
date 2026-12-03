import { NestFactory } from '@nestjs/core'
import { isAbsolute } from 'node:path'
import { pathToFileURL } from 'node:url'

export async function createPackage(options) {
  const entry = process.env.BENCH_PACKAGE_ENTRY
  if (!entry || !isAbsolute(entry)) throw new Error('Set BENCH_PACKAGE_ENTRY to the installed tarball entry')
  const { RagModule, RagService, RagWorker, migrateRag } = await import(pathToFileURL(entry).href)
  await migrateRag(options.pool)
  const app = await NestFactory.createApplicationContext(RagModule.register(options), {
    logger: false, abortOnError: false,
  })
  const worker = app.get(RagWorker)
  return { service: app.get(RagService), process: job => worker.process(job), close: () => app.close() }
}

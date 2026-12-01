import { execFile } from 'node:child_process'
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'

const execute = promisify(execFile)
const repository = resolve(import.meta.dirname, '../..')
const packageName = '@nestarc/rag'
const requireFromRepository = createRequire(join(repository, 'package.json'))
const processOptions = { timeout: 30_000, killSignal: 'SIGKILL' as const }

async function packPackage(directory: string): Promise<string> {
  const { stdout } = await execute('npm', [
    'pack', '--json', '--cache', join(directory, 'pack-cache'), '--pack-destination', directory,
  ], { ...processOptions, cwd: repository })
  const [archive]: { filename: string; files: { path: string }[] }[] = JSON.parse(stdout)
  const manifest = JSON.parse(await readFile(join(repository, 'package.json'), 'utf8'))
  const entry = (typeof manifest.exports === 'string' ? manifest.exports : manifest.main ?? 'index.js').replace(/^\.\//, '')
  if (!archive.files.some(file => file.path === entry)) {
    throw new Error(`Packed ${packageName} is missing its runtime entry: ${entry}`)
  }
  return join(directory, archive.filename)
}

async function consumerDependencies(archive: string): Promise<Record<string, string>> {
  const dependencies: Record<string, string> = { [packageName]: `file:${archive}` }
  const hostPackages = ['@nestjs/common', '@nestjs/core', 'reflect-metadata', 'rxjs', 'pg', 'bullmq', 'ioredis']
  for (const name of hostPackages) {
    // Use the same Redis client as BullMQ, including with a nested npm installation.
    const manifest = name === 'ioredis'
      ? createRequire(requireFromRepository.resolve('bullmq')).resolve('ioredis/package.json')
      : join(repository, 'node_modules', name, 'package.json')
    const installed = JSON.parse(await readFile(manifest, 'utf8'))
    dependencies[name] = installed.version
  }
  return dependencies
}

export async function withPackedConsumer<T>(run: (directory: string) => Promise<T>): Promise<T> {
  const directory = await mkdtemp(join(tmpdir(), 'nestarc-rag-consumer-'))
  try {
    const archive = process.env.RAG_TEST_PACKAGE_TARBALL || await packPackage(directory)
    const consumer = join(directory, 'consumer')
    await mkdir(consumer)
    const dependencies = await consumerDependencies(archive)
    await writeFile(join(consumer, 'package.json'), JSON.stringify({
      name: 'rag-e2e-consumer', version: '0.0.0', private: true, type: 'module', dependencies,
    }))
    await execute('npm', ['install', '--ignore-scripts', '--no-audit', '--no-fund', '--prefer-offline'], {
      ...processOptions,
      cwd: consumer,
    })
    await copyFile(join(import.meta.dirname, 'scenario.mjs'), join(consumer, 'scenario.mjs'))
    await copyFile(join(consumer, 'node_modules', packageName, 'examples', 'answer-question.mjs'), join(consumer, 'answer-question.mjs'))
    return await run(consumer)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

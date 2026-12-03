import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { gunzipSync } from 'node:zlib'
import { writeReport } from './report.mjs'

const here = import.meta.dirname
const outDir = resolve(process.argv[2] ?? join(here, 'results/short'))
const readJson = async name => JSON.parse(await readFile(join(outDir, name), 'utf8'))
const [checks, quality, loads, metadata, snapshots] = await Promise.all([
  readJson('acceptance.json'), readJson('quality.json'), readJson('load-runs.json'),
  readJson('environment.json'), readJson('snapshots.json'),
])
if (!metadata.finishedAt) throw new Error('Load matrix has not finished')
const numCells = { short: 10, full: 9, representative: 2, 'representative-full': 2 }[metadata.profile.name]
if (loads.length !== 2 * numCells * metadata.profile.trials) throw new Error('Incomplete paired measurements')
for (const variant of ['A', 'B']) {
  if (!checks.variants[variant]?.passed) throw new Error(variant + ' failed acceptance')
  for (const row of loads.filter(row => row.variant === variant)) {
    const lines = gunzipSync(await readFile(join(outDir, row.rawFile))).toString().trim().split('\n').map(JSON.parse)
    const measured = lines.filter(line => line.phase === 'measure')
    const ok = measured.filter(line => line.status === 'ok')
    if (measured.length !== row.scheduled || ok.length !== row.success || ok.some(line => line.hits !== 5)) {
      throw new Error('Incomplete HTTP responses or inconsistent raw counters in ' + row.rawFile)
    }
    const times = ok.map(line => line.latencyMs).sort((a,b) => a-b)
    const p95 = times.length ? times[Math.ceil(.95 * times.length) - 1] : null
    if (p95 !== row.p95) throw new Error('Raw p95 mismatch in ' + row.rawFile)
  }
}
const fixtureHash = createHash('sha256').update(await readFile(join(outDir, 'quality-fixture.json'))).digest('hex')
if (fixtureHash !== quality.metadata.snapshotSha256) throw new Error('Quality fixture hash does not match')
const costs = await readJson('implementation-cost.json')
await writeReport({ outDir, acceptance: checks.variants, quality, loads,
  metadata: { ...metadata, snapshots, qualityFixtureSha256: fixtureHash, qualitySource: quality.metadata.source }, costs })
console.log(join(outDir, 'result.md'))

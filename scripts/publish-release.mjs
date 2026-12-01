import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import manifest from '../package.json' with { type: 'json' }

const [mode, filename] = process.argv.slice(2)
if (!['--dry-run', '--publish'].includes(mode) || !filename) {
  throw new Error('Usage: node scripts/publish-release.mjs <--dry-run|--publish> <tarball>')
}

const archive = resolve(filename)
const registry = 'https://registry.npmjs.org'
const { name, version } = JSON.parse(execFileSync('tar', ['-xOzf', archive, 'package/package.json'], { encoding: 'utf8' }))
if (name !== manifest.name || version !== manifest.version) {
  throw new Error(`Expected ${manifest.name}@${manifest.version}, found ${name}@${version} in the tarball`)
}

// A retry or a first release promoted by a maintainer can already exist on npm.
const response = await fetch(`${registry}/${encodeURIComponent(name)}/${encodeURIComponent(version)}`, {
  signal: AbortSignal.timeout(30_000),
})
if (response.ok) {
  const published = await response.json()
  const integrity = 'sha512-' + createHash('sha512').update(readFileSync(archive)).digest('base64')
  if (published.dist?.integrity !== integrity) {
    throw new Error(`The published ${name}@${version} has different tarball contents`)
  }
  console.log(`npm already has the verified tarball for ${name}@${version}`)
} else if (response.status === 404) {
  execFileSync('npm', [
    'publish', archive, '--registry', registry, '--access', 'public', '--ignore-scripts',
    // npm's default latest tag also protects against promoting an older stable version.
    ...(version.split('+', 1)[0].includes('-') ? ['--tag', 'next'] : []),
    mode === '--dry-run' ? '--dry-run' : '--provenance',
  ], { stdio: 'inherit' })
} else {
  throw new Error(`npm registry returned HTTP ${response.status} while checking ${name}@${version}`)
}

import assert from 'node:assert/strict'
import test from 'node:test'
import { doc, input, scope } from '../support/data.ts'
import { isActiveRevision } from '../support/database.ts'
import { createFixture } from '../support/fixture.ts'

type Fixture = Awaited<ReturnType<typeof createFixture>>
type Target = ReturnType<typeof doc>
type Gate = ReturnType<Fixture['embedder']['hold']>

const refund = doc('A', 'support')
const indexing = { model: 'fixture-v1', dimensions: 3, chunkSize: 8 }

async function submit(
  fixture: Fixture,
  revision: number,
  target: Target = refund,
  chunks = [`v${revision}-first`, `v${revision}-final`],
) {
  const title = `${target.sourceId} v${revision}`
  const { jobId, documentId } = await fixture.rag.upsertDocument({
    scope: scope(target.tenantId, [target.knowledgeBaseId]),
    ...input(target, revision, chunks.join(''), { title, indexing }),
  })
  return { target, revision, title, chunks, jobId, documentId }
}

type Version = Awaited<ReturnType<typeof submit>>

async function expectVisible(fixture: Fixture, tenantId: string, versions: Version[]) {
  const hits = await fixture.peer.retrieve({
    scope: scope(tenantId, ['support'], false),
    query: 'refund',
    topK: 20,
  })
  const expected = versions.flatMap(({ target, title, revision, documentId, chunks }) =>
    chunks.map((text, i) => ({
      ...target, documentId, revision, title, text,
      location: { start: i * indexing.chunkSize, end: i * indexing.chunkSize + text.length },
    })),
  )
  const actual = hits.map(({ tenantId, knowledgeBaseId, sourceId, documentId, revision, title, text, location }) =>
    ({ tenantId, knowledgeBaseId, sourceId, documentId, revision, title, text, location }),
  )
  type Chunk = { sourceId: string; location: { start: number } }
  const bySourceAndOffset = (a: Chunk, b: Chunk) =>
    a.sourceId.localeCompare(b.sourceId) || a.location.start - b.location.start
  assert.deepEqual(actual.sort(bySourceAndOffset), expected.sort(bySourceAndOffset))
}

async function waitForGate(gate: Gate, delivery: Promise<unknown>) {
  await Promise.race([
    gate.entered,
    delivery.then(() => assert.fail('Worker finished before reaching the requested barrier')),
  ])
}

async function withEmbeddingPaused<T>(
  fixture: Fixture,
  version: Version,
  check: () => Promise<T>,
  outcome: 'resume' | 'fail',
) {
  const gate = fixture.embedder.hold(version.chunks.at(-1)!)
  const delivery = fixture.queue.deliver(version.jobId)
  try {
    await waitForGate(gate, delivery)
    return await check()
  } finally {
    if (outcome === 'fail') {
      gate.fail()
      await assert.rejects(delivery)
    } else {
      gate.release()
      await delivery
    }
  }
}

test('R01 partial embedding and a failed update keep the complete previous revision searchable', async (t) => {
  const fixture = await createFixture(t)
  const previous = await submit(fixture, 1)
  await fixture.queue.deliver(previous.jobId)
  const update = await submit(fixture, 2)

  await withEmbeddingPaused(fixture, update, () => expectVisible(fixture, 'A', [previous]), 'fail')
  await expectVisible(fixture, 'A', [previous])
  await fixture.queue.redeliver(update.jobId)
  await expectVisible(fixture, 'A', [update])
})

test('R02 late completion and redelivery of v2 preserve the active v3 and its status', async (t) => {
  const fixture = await createFixture(t)
  const first = await submit(fixture, 1)
  await fixture.queue.deliver(first.jobId)
  const delayed = await submit(fixture, 2)
  async function expectLatest(latest: Version) {
    await expectVisible(fixture, 'A', [latest])
    const status = await fixture.peer.getDocumentStatus({ scope: scope('A', ['support']), ...refund })
    assert.equal(status?.state, 'ready')
    assert.equal(status?.revision, latest.revision)
    assert.equal(status?.documentId, latest.documentId)
  }
  const latest = await withEmbeddingPaused(fixture, delayed, async () => {
    const third = await submit(fixture, 3)
    await fixture.queue.redeliver(third.jobId)
    await expectLatest(third)
    return third
  }, 'resume')
  await expectLatest(latest)
  await fixture.queue.redeliver(delayed.jobId)
  await expectLatest(latest)
})

test('R03 deleting during an update survives late delivery and preserves adjacent documents', async (t) => {
  const fixture = await createFixture(t)
  const original = await submit(fixture, 1)
  const neighbor = await submit(fixture, 1, doc('A', 'support', 'manual/contact'), ['neighbor'])
  const otherTenant = await submit(fixture, 1, doc('B', 'support'), ['B-refund'])
  await fixture.queue.drain()
  await expectVisible(fixture, 'A', [original, neighbor])
  await expectVisible(fixture, 'B', [otherTenant])

  const delayed = await submit(fixture, 2)
  async function expectSurvivors() {
    await expectVisible(fixture, 'A', [neighbor])
    await expectVisible(fixture, 'B', [otherTenant])
  }
  await withEmbeddingPaused(fixture, delayed, async () => {
    await fixture.rag.deleteDocument({ scope: scope('A', ['support']), ...refund })
    await expectSurvivors()
  }, 'resume')
  await expectSurvivors()
  await fixture.queue.redeliver(delayed.jobId)
  await expectSurvivors()
  await fixture.queue.drain()
  const remaining = await fixture.inspect.payload(refund)
  assert.equal(remaining.originals, 0)
  assert.equal(remaining.chunks, 0)
  assert.equal(remaining.vectors, 0)
  await expectSurvivors()
})

test('R04 redelivery after commit and before ack preserves exactly one active revision', async (t) => {
  const fixture = await createFixture(t)
  const original = await submit(fixture, 1)
  await fixture.queue.deliverWithoutAck(original.jobId)
  await expectVisible(fixture, 'A', [original])
  await fixture.queue.redeliver(original.jobId)
  await expectVisible(fixture, 'A', [original])
  const status = await fixture.peer.getDocumentStatus({ scope: scope('A', ['support']), ...refund })
  assert.equal(status?.state, 'ready')
  assert.equal(status?.revision, original.revision)
  const rows = await fixture.inspect.payload(refund)
  assert.equal(rows.activeVersions, 1)
  assert.equal(rows.activeChunks, original.chunks.length)
})

test('R05 readers retain the complete previous revision through an activation rollback', async (t) => {
  const fixture = await createFixture(t)
  const previous = await submit(fixture, 1)
  await fixture.queue.deliver(previous.jobId)
  const update = await submit(fixture, 2)
  const lastChunk = fixture.embedder.hold(update.chunks.at(-1)!)
  const delivery = fixture.queue.deliver(update.jobId)

  try {
    await waitForGate(lastChunk, delivery)
    const commit = fixture.activation.holdNextCommit(
      client => isActiveRevision(client, refund, update.chunks.join('')),
    )
    try {
      lastChunk.release()
      await waitForGate(commit, delivery)
      await expectVisible(fixture, 'A', [previous])
    } finally {
      commit.fail()
    }
  } finally {
    lastChunk.release()
    await assert.rejects(delivery)
  }
  await expectVisible(fixture, 'A', [previous])
  await fixture.queue.redeliver(update.jobId)
  await expectVisible(fixture, 'A', [update])
})

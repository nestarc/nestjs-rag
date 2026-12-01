import assert from 'node:assert/strict'
import test from 'node:test'
import { doc, input, scope } from '../support/data.ts'
import { createFixture } from '../support/fixture.ts'

const writer = scope('A', ['support'])
const reader = scope('A', ['support'], false)
const target = doc('A', 'support')
const query = { scope: reader, query: 'refund', topK: 20 }

function indexing(chunkSize: number) {
  return { model: 'fixture-v1', dimensions: 3, chunkSize }
}

test('D01 text and Markdown become searchable with evidence from the indexed revision', async (t) => {
  const { rag, peer, queue } = await createFixture(t)

  for (const format of ['text', 'markdown'] as const) {
    const ref = doc('A', 'support', `manual/${format}`)
    const text = format === 'text' ? 'Refund: 7 days.' : '# Refund\n21 days.'
    const title = `Policy (${format})`
    const submission = await rag.upsertDocument({
      scope: writer,
      ...input(ref, 1, text, { format, title, indexing: indexing(8) }),
    })
    assert.ok(typeof submission.documentId === 'string' && submission.documentId.length > 0)
    const statusBefore = await peer.getDocumentStatus({ scope: reader, ...ref })
    assert.ok(statusBefore && ['pending', 'processing'].includes(statusBefore.state))
    const before = await peer.retrieve(query)
    assert.ok(before.every(hit => hit.sourceId !== ref.sourceId))

    await queue.drain()

    const ready = await peer.getDocumentStatus({ scope: reader, ...ref })
    assert.equal(ready?.state, 'ready')
    assert.equal(ready?.documentId, submission.documentId)
    assert.equal(ready?.revision, 1)
    const hits = (await peer.retrieve(query))
      .filter(hit => hit.sourceId === ref.sourceId)
      .sort((a, b) => a.location.start - b.location.start)
    const starts = format === 'text' ? [0, 8] : [0, 8, 16]
    assert.equal(hits.length, starts.length)
    for (const [i, hit] of hits.entries()) {
      const start = starts[i]
      const end = Math.min(start + 8, text.length)
      assert.deepEqual(hit.location, { start, end })
      assert.equal(hit.text, text.slice(start, end))
      assert.equal(hit.title, title)
      assert.equal(hit.documentId, submission.documentId)
      assert.equal(hit.revision, 1)
      assert.equal(hit.tenantId, ref.tenantId)
      assert.equal(hit.knowledgeBaseId, ref.knowledgeBaseId)
    }
  }
})

test('D02 concurrent and repeated submissions converge and a conflicting revision is rejected', async (t) => {
  const { rag, peer, queue, inspect } = await createFixture(t)
  const original = { scope: writer, ...input(target, 1, 'Refund within 7 days.') }
  const [first, second] = await Promise.all([
    rag.upsertDocument(original),
    peer.upsertDocument(original),
  ])
  assert.equal(second.documentId, first.documentId)
  await queue.drain()
  const replay = await peer.upsertDocument(original)
  assert.equal(replay.documentId, first.documentId)
  await queue.drain()

  await assert.rejects(
    () => rag.upsertDocument({ ...original, text: 'Refund within 365 days.' }),
    { code: 'REVISION_CONFLICT' },
  )
  await queue.drain()

  const hits = await peer.retrieve(query)
  assert.deepEqual(hits.map(hit => [hit.documentId, hit.revision, hit.text]), [
    [first.documentId, 1, original.text],
  ])
  const payload = await inspect.payload(target)
  assert.equal(payload.activeVersions, 1)
  assert.equal(payload.activeChunks, 1)
})

test('D03 failed first ingestion exposes its job and retry indexes every chunk once', async (t) => {
  const { rag, peer, queue, embedder, inspect } = await createFixture(t)
  const request = input(target, 7, 'first second', { indexing: indexing(6) })
  const submission = await rag.upsertDocument({ scope: writer, ...request })
  assert.ok(typeof submission.jobId === 'string' && submission.jobId.length > 0)
  embedder.failNext()
  await assert.rejects(() => queue.deliver(submission.jobId))

  const failed = await peer.getDocumentStatus({ scope: reader, ...target })
  assert.equal(failed?.state, 'failed')
  assert.equal(failed?.revision, 7)
  assert.equal(failed?.documentId, submission.documentId)
  assert.equal(failed?.jobId, submission.jobId)
  assert.deepEqual(await peer.retrieve(query), [])

  await queue.redeliver(submission.jobId)
  const status = await peer.getDocumentStatus({ scope: reader, ...target })
  assert.equal(status?.state, 'ready')
  const hits = (await peer.retrieve(query)).sort((a, b) => a.location.start - b.location.start)
  assert.deepEqual(hits.map(hit => [hit.documentId, hit.revision, hit.text]), [
    [submission.documentId, 7, 'first '],
    [submission.documentId, 7, 'second'],
  ])
  assert.equal((await inspect.payload(target)).activeChunks, 2)
})

test('D04 changing chunk size reindexes the same source revision and identical settings converge', async (t) => {
  const { rag, peer, queue, inspect } = await createFixture(t)
  const text = 'abcdefghijkl'
  const submit = (size: number) => rag.upsertDocument({
    scope: writer, ...input(target, 4, text, { indexing: indexing(size) }),
  })
  const evidence = async () => (await peer.retrieve(query))
    .sort((a, b) => a.location.start - b.location.start)
    .map(hit => [hit.documentId, hit.revision, hit.text, hit.location.start, hit.location.end])

  const { documentId } = await submit(6)
  await queue.drain()
  assert.deepEqual(await evidence(), [
    [documentId, 4, 'abcdef', 0, 6],
    [documentId, 4, 'ghijkl', 6, 12],
  ])
  const newChunks = [
    [documentId, 4, 'abcd', 0, 4],
    [documentId, 4, 'efgh', 4, 8],
    [documentId, 4, 'ijkl', 8, 12],
  ]
  for (let attempt = 0; attempt < 2; attempt++) {
    await submit(4)
    await queue.drain()
    const status = await peer.getDocumentStatus({ scope: reader, ...target })
    assert.equal(status?.state, 'ready')
    assert.equal(status?.revision, 4)
    assert.equal(status?.indexing.model, 'fixture-v1')
    assert.equal(status?.indexing.dimensions, 3)
    assert.equal(status?.indexing.chunkSize, 4)
    assert.deepEqual(await evidence(), newChunks)
    const payload = await inspect.payload(target)
    assert.equal(payload.activeVersions, 1)
    assert.equal(payload.activeChunks, 3)
  }
})

test('D05 delete immediately hides only the target and cleanup removes its stored payload', async (t) => {
  const { rag, peer, queue, inspect } = await createFixture(t)
  const neighbor = doc('A', 'support', 'manual/shipping')
  const deleted = await rag.upsertDocument({ scope: writer, ...input(target, 1, 'Refund policy') })
  const retained = await rag.upsertDocument({ scope: writer, ...input(neighbor, 1, 'Shipping policy') })
  await queue.drain()
  const ids = async () => (await peer.retrieve(query)).map(hit => hit.documentId).sort()
  assert.deepEqual(await ids(), [deleted.documentId, retained.documentId].sort())
  const before = await inspect.payload(target)
  assert.ok(before.originals > 0 && before.chunks > 0 && before.vectors > 0)

  await rag.deleteDocument({ scope: writer, ...target })
  assert.deepEqual(await ids(), [retained.documentId])
  await queue.drain()
  assert.deepEqual(await ids(), [retained.documentId])
  const after = await inspect.payload(target)
  assert.deepEqual([after.originals, after.chunks, after.vectors], [0, 0, 0])
})

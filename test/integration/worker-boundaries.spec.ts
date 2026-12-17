import assert from 'node:assert/strict'
import test from 'node:test'
import { defaultIndexing, doc, input, scope, type Indexing } from '../support/data.ts'
import { createFixture } from '../support/fixture.ts'

const target = doc('A', 'support')
const access = scope('A', ['support'])
const query = { scope: access, query: 'policy', topK: 100 }

test('one-unit chunks preserve supplementary characters and their original offsets across batches', async t => {
  const { rag, peer, queue } = await createFixture(t)
  const body = '😀한'.repeat(34)
  await rag.upsertDocument({
    scope: access, ...input(target, 1, body, { indexing: { ...defaultIndexing, chunkSize: 1 } }),
  })
  await queue.drain()
  const hits = (await peer.retrieve(query)).sort((a, b) => a.location.start - b.location.start)
  assert.deepEqual(hits.map(hit => hit.text), Array.from(body))
  let offset = 0
  for (const hit of hits) {
    const end = offset + hit.text.length
    assert.deepEqual(hit.location, { start: offset, end })
    assert.equal(body.slice(offset, end), hit.text)
    offset = end
  }
  assert.equal(offset, body.length)
})

for (const fault of ['mutated dimensions', 'a sparse vector list'] as const) {
  test(`a later batch with ${fault} fails without replacing the searchable revision and can be retried`, async t => {
    const { rag, peer, queue, embedder, inspect } = await createFixture(t)
    const document = { scope: access, ...target }
    await rag.upsertDocument({ scope: access, ...input(target, 1, 'previous policy') })
    await queue.drain()

    const indexing = { ...defaultIndexing, chunkSize: 1 }
    const body = 'a'.repeat(64) + 'bc'
    const update = await rag.upsertDocument({ scope: access, ...input(target, 2, body, { indexing }) })
    const received: Indexing[] = []
    const embedDocuments = t.mock.method(embedder, 'embedDocuments', async (texts: string[], options: Indexing) => {
      received.push({ ...options })
      if (!texts.includes('c')) {
        // Changes to the first batch's options must not affect subsequent batches.
        Reflect.set(options, 'model', 'changed-by-adapter')
        return texts.map(() => [1, 0, 0])
      }
      if (fault === 'mutated dimensions') {
        Reflect.set(options, 'dimensions', 2)
        return texts.map(() => [1, 0])
      }
      const vectors = texts.map(() => [1, 0, 0])
      delete vectors[0]
      return vectors
    })
    await assert.rejects(queue.deliver(update.jobId), { code: 'INVALID_EMBEDDING' })
    embedDocuments.mock.restore()
    assert.deepEqual(received, [indexing, indexing])
    assert.deepEqual(await peer.getDocumentStatus(document), { ...update, revision: 2, indexing, state: 'failed' })
    assert.deepEqual((await peer.retrieve(query)).map(hit => [hit.revision, hit.text]), [[1, 'previous policy']])
    assert.equal((await inspect.payload(target)).chunks, 1)

    await queue.redeliver(update.jobId)
    assert.deepEqual(await peer.getDocumentStatus(document), { ...update, revision: 2, indexing, state: 'ready' })
    const hits = (await peer.retrieve(query)).sort((a, b) => a.location.start - b.location.start)
    assert.ok(hits.every(hit => hit.revision === 2))
    assert.deepEqual(hits.map(hit => hit.text), Array.from(body))
  })
}

for (const timing of ['before', 'after'] as const) {
  test(`a duplicate that fails ${timing} publication leaves one complete active version`, async t => {
    const { rag, peer, queue, embedder, inspect } = await createFixture(t)
    const body = 'policy text'
    const { jobId } = await rag.upsertDocument({ scope: access, ...input(target, 1, body) })
    const gate = embedder.hold(body)
    const primary = queue.deliver(jobId)
    try {
      await Promise.race([gate.entered, primary.then(() => assert.fail('worker missed the embedding gate'))])
      if (timing === 'before') {
        embedder.failNext()
        await assert.rejects(queue.redeliver(jobId), /Injected document embedding failure/)
        assert.deepEqual(await peer.retrieve(query), [])
      } else {
        await queue.redeliver(jobId)
        assert.equal((await peer.getDocumentStatus({ scope: access, ...target }))?.state, 'ready')
        gate.fail()
      }
    } finally {
      gate.release()
      await primary
    }

    assert.equal((await peer.getDocumentStatus({ scope: access, ...target }))?.state, 'ready')
    assert.deepEqual((await peer.retrieve(query)).map(hit => hit.text), [body])
    const { activeVersions, activeChunks } = await inspect.payload(target)
    assert.deepEqual([activeVersions, activeChunks], [1, 1])
  })
}

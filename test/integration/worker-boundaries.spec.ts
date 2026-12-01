import assert from 'node:assert/strict'
import test from 'node:test'
import { defaultIndexing, doc, input, scope } from '../support/data.ts'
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

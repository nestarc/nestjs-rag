import assert from 'node:assert/strict'
import test from 'node:test'
import { doc, input, scope } from '../support/data.ts'
import { createFixture } from '../support/fixture.ts'

const target = doc('A', 'support')
const write = scope('A', ['support'])
const read = scope('A', ['support'], false)
const query = { scope: read, query: 'refund', topK: 5 }

test('a failed dispatch preserves the explicit retry flag until the queue accepts the job', async t => {
  const { rag, peer, queue, embedder } = await createFixture(t)
  const request = { scope: write, ...input(target, 1, 'Refund policy') }
  const status = () => peer.getDocumentStatus({ scope: read, ...target })
  const submission = await rag.upsertDocument(request)
  embedder.failNext()
  await assert.rejects(queue.deliver(submission.jobId))

  const enqueue = t.mock.method(queue, 'enqueue')
  enqueue.mock.mockImplementationOnce(async () => { throw new Error('Queue unavailable') })
  await assert.rejects(rag.upsertDocument(request), /Queue unavailable/)
  assert.equal((await status())?.state, 'failed')
  assert.deepEqual(await rag.upsertDocument(request), submission)
  assert.deepEqual(enqueue.mock.calls.map(call => call.arguments), [
    [{ id: submission.jobId }, true], [{ id: submission.jobId }, true],
  ])
  assert.equal((await status())?.state, 'pending')
  await queue.drain()
  assert.equal((await status())?.state, 'ready')
})

test('a late enqueue response cannot overwrite a newer failure or success of the same job', async t => {
  const { rag, peer, queue, embedder } = await createFixture(t)
  const request = { scope: write, ...input(target, 1, 'Refund policy') }
  const submission = await rag.upsertDocument(request)
  embedder.failNext()
  await assert.rejects(queue.deliver(submission.jobId))

  // Both deliveries finish before their enqueue calls return to the submitter.
  const enqueue = t.mock.method(queue, 'enqueue')
  enqueue.mock.mockImplementationOnce(async job => {
    embedder.failNext()
    await assert.rejects(queue.redeliver(job.id), /Injected document embedding failure/)
    return job.id
  })
  assert.deepEqual(await rag.upsertDocument(request), submission)
  assert.equal((await peer.getDocumentStatus(request))?.state, 'failed')
  enqueue.mock.mockImplementationOnce(async job => {
    await queue.redeliver(job.id)
    return job.id
  })
  assert.deepEqual(await rag.upsertDocument(request), submission)
  assert.equal((await peer.getDocumentStatus(request))?.state, 'ready')
})

test('resubmission recovers the committed version after enqueue fails', async t => {
  const { rag, peer, queue, inspect } = await createFixture(t)
  const request = { scope: write, ...input(target, 1, 'Refund policy') }
  t.mock.method(queue, 'enqueue', async () => { throw new Error('Queue unavailable') }, { times: 1 })

  await assert.rejects(rag.upsertDocument(request), /Queue unavailable/)
  const pending = await peer.getDocumentStatus({ scope: read, ...target })
  assert.ok(pending)
  assert.equal(pending.state, 'pending')
  assert.deepEqual(queue.snapshot(), [])
  assert.deepEqual(await peer.retrieve(query), [])

  const retry = await peer.upsertDocument(request)
  assert.equal(retry.jobId, pending.jobId)
  assert.equal(retry.documentId, pending.documentId)
  await queue.drain()
  const hits = await rag.retrieve(query)
  assert.deepEqual(hits.map(hit => [hit.documentId, hit.text]), [[pending.documentId, request.text]])
  assert.equal((await inspect.payload(target)).originals, 1)
})

test('a job for a deleted document cannot overwrite a recreated source with the same revision', async t => {
  const { rag, peer, queue, embedder } = await createFixture(t)
  const old = await rag.upsertDocument({ scope: write, ...input(target, 1, 'Old policy') })
  const gate = embedder.hold('Old policy')
  const delivery = queue.deliver(old.jobId)
  async function expectReplacement() {
    const hits = await peer.retrieve(query)
    assert.deepEqual(hits.map(hit => [hit.documentId, hit.revision, hit.text]), [[replacementId, 1, 'New policy']])
  }

  let replacementId: string
  try {
    await Promise.race([gate.entered, delivery.then(() => assert.fail('Old job missed embedding gate'))])
    await rag.deleteDocument({ scope: write, ...target })
    const replacement = await peer.upsertDocument({ scope: write, ...input(target, 1, 'New policy') })
    replacementId = replacement.documentId
    assert.notEqual(replacement.jobId, old.jobId)
    await queue.redeliver(replacement.jobId)
    await expectReplacement()
  } finally {
    gate.release()
    await delivery
  }

  await expectReplacement()
  await queue.redeliver(old.jobId)
  await expectReplacement()
})

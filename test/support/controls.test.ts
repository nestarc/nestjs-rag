import assert from 'node:assert/strict'
import test from 'node:test'
import { createEmbedder, ManualQueue } from './controls.ts'

test('embedding control pauses only the matching chunk and releases the gate after one attempt', async () => {
  const embedder = createEmbedder()
  const gate = embedder.hold('final chunk')
  const blocked = assert.rejects(embedder.embedDocuments(['[b] first', 'final chunk']), /Injected failure/)
  try {
    await gate.entered
    assert.deepEqual(await embedder.embedQuery('final chunk'), [1, 0, 0])
    const scores = (await embedder.embedDocuments(['[hr]', '[b]', '[a]', 'other'])).map(([score]) => score)
    assert.deepEqual(scores, [1, 0.8, 0.6, 0])
  } finally {
    gate.fail()
    await blocked
  }

  assert.deepEqual(await embedder.embedDocuments(['final chunk']), [[0, 1, 0]])
  embedder.failNext()
  await assert.rejects(embedder.embedDocuments(['another chunk']), /Injected document embedding failure/)
  assert.deepEqual(await embedder.embedDocuments(['another chunk']), [[0, 1, 0]])
})

test('queue replays an unacknowledged payload on another worker and preserves failed jobs', async () => {
  const queue = new ManualQueue()
  const calls: string[] = []
  queue.bind(async job => {
    calls.push(`primary:${job.id}`)
    if (job.id === 'failure') throw new Error('worker failed')
    job.text = 'changed by worker'
  }, async job => {
    calls.push(`secondary:${job.id}`)
    assert.equal(job.text, 'original')
  })
  const original = { id: 'lost-ack', text: 'original' }
  await queue.enqueue(original)
  await queue.deliverWithoutAck(original.id)
  assert.deepEqual(queue.snapshot(), [{ id: original.id, pending: true, job: original }])
  await queue.redeliver(original.id)
  assert.equal(queue.snapshot()[0].pending, false)

  await queue.enqueue({ id: 'failure', text: 'original' })
  await assert.rejects(queue.drain(), /worker failed/)
  assert.ok(queue.snapshot().some(({ id, pending }) => id === 'failure' && pending))
  await queue.redeliver('failure')
  await queue.drain()
  assert.deepEqual(calls, ['primary:lost-ack', 'secondary:lost-ack', 'primary:failure', 'secondary:failure'])
})

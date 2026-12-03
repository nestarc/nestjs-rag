import assert from 'node:assert/strict'
import { setTimeout as sleep } from 'node:timers/promises'

const timeoutMs = 30_000

function controlled(base) {
  const gates = new Set()
  return {
    embedder: {
      embedQuery: (query, indexing) => base.embedQuery(query, indexing),
      async embedDocuments(texts, indexing) {
        for (const gate of gates) {
          const at = texts.findIndex(text => text.includes(gate.marker))
          if (at < 0) continue
          gates.delete(gate)
          // Complete earlier chunks before blocking the final part of the update.
          const prefix = at ? await base.embedDocuments(texts.slice(0, at), indexing) : []
          gate.enter.resolve()
          const outcome = await gate.resume.promise
          if (outcome === 'fail') throw new Error('Injected document embedding failure')
          return prefix.concat(await base.embedDocuments(texts.slice(at), indexing))
        }
        return base.embedDocuments(texts, indexing)
      },
    },
    hold(marker) {
      const gate = { marker, enter: Promise.withResolvers(), resume: Promise.withResolvers() }
      gates.add(gate)
      return {
        async entered() {
          const timer = AbortSignal.timeout(timeoutMs)
          await Promise.race([gate.enter.promise, new Promise((_, reject) => {
            timer.addEventListener('abort', () => reject(new Error('Worker did not reach ' + marker)), { once: true })
          })])
        },
        release(outcome = 'continue') {
          gates.delete(gate)
          gate.resume.resolve(outcome)
        },
      }
    },
  }
}

export async function runAcceptance({ makeHost, baseEmbedder }) {
  const control = controlled(baseEmbedder)
  const principals = {
    writer: { tenantId: 'accept-a', knowledgeBaseIds: ['support', 'staff'], writable: true },
    reader: { tenantId: 'accept-a', knowledgeBaseIds: ['support'], writable: false },
    empty: { tenantId: 'accept-a', knowledgeBaseIds: [], writable: false },
    other: { tenantId: 'accept-b', knowledgeBaseIds: ['support'], writable: true },
  }
  const host = await makeHost({ principals, embedder: control.embedder })
  const checks = []
  const originals = new Map()
  const address = (sourceId, tenantId = 'accept-a', knowledgeBaseId = 'support') => ({ sourceId, tenantId, knowledgeBaseId })
  const key = ({ tenantId, knowledgeBaseId, sourceId, revision }) => JSON.stringify([tenantId, knowledgeBaseId, sourceId, revision])

  async function request(token, method, body) {
    const response = await fetch(new URL('/' + method, host.url), {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    })
    const data = await response.json()
    if (!response.ok) throw Object.assign(new Error(data?.message ?? response.statusText), { code: data?.code, status: response.status })
    return data
  }
  function submit(target, revision, text, indexing, token = 'writer') {
    const input = { ...target, revision, text, title: target.sourceId, format: 'markdown', indexing }
    originals.set(key(input), text)
    return request(token, 'upsert', input)
  }
  const status = (target, token = 'writer') => request(token, 'status', target)
  async function settled(target, jobId, state = 'ready', token = 'writer', retry = false) {
    const deadline = Date.now() + timeoutMs
    let last
    do {
      last = await status(target, token)
      assert.equal(last?.jobId, jobId, 'Unexpected latest submission')
      if (last.state === state) return last
      // An accepted explicit retry retains the same failed version until a worker claims it.
      assert.ok(last.state !== 'failed' || state === 'failed' || retry, 'Failed before ready')
      await sleep(15)
    } while (Date.now() < deadline)
    throw new Error('Timed out waiting for ' + state + ', last state ' + last?.state)
  }
  async function search(token) {
    // Request the complete small acceptance corpus so partial indexing and leaks are observable.
    const hits = await request(token, 'search', { query: '환불 정책', topK: 1000 })
    const scope = principals[token]
    assert.ok(Array.isArray(hits))
    for (const hit of hits) {
      assert.equal(hit.tenantId, scope.tenantId)
      assert.ok(scope.knowledgeBaseIds.includes(hit.knowledgeBaseId))
      const original = originals.get(key(hit))
      assert.equal(typeof original, 'string')
      const { start, end } = hit.location
      assert.ok(Number.isInteger(start) && Number.isInteger(end) && start >= 0 && start < end && end <= original.length)
      assert.equal(original.slice(start, end), hit.text)
    }
    return hits
  }
  async function visible(target, revision, documentId, token = 'reader') {
    const hits = (await search(token)).filter(hit =>
      hit.sourceId === target.sourceId && hit.knowledgeBaseId === target.knowledgeBaseId)
    if (revision === null) return assert.equal(hits.length, 0)
    assert.ok(hits.length > 0, 'Expected at least one passage')
    const original = originals.get(key({ ...target, revision }))
    let end = 0
    for (const hit of hits.sort((a, b) => a.location.start - b.location.start)) {
      assert.equal(hit.revision, revision)
      assert.equal(hit.documentId, documentId)
      assert.equal(hit.location.start, end, 'Gap, overlap, or duplicate chunk')
      end = hit.location.end
    }
    assert.equal(end, original.length, 'Missing trailing chunk')
  }
  async function check(id, fn) {
    try {
      await fn()
      checks.push({ id, passed: true })
    } catch (error) {
      checks.push({ id, passed: false, error: error.message, code: error.code })
    }
  }

  try {
    await check('tenant-and-knowledge-base-scopes-and-citations', async () => {
      const first = address('refund-policy')
      const second = address('refund-policy', 'accept-b')
      const staff = address('refund-exception', 'accept-a', 'staff')
      const rows = [
        [first, 'writer', '📜 구매 후 14일 안에 환불할 수 있습니다.'],
        [second, 'other', '📦 구매 후 30일 안에 환불할 수 있습니다.'],
        [staff, 'writer', '심사 중인 예외 정책은 담당자만 읽을 수 있습니다.'],
      ]
      for (const [target, token, text] of rows) {
        const job = await submit(target, 1, text, undefined, token)
        await settled(target, job.jobId, 'ready', token)
        await visible(target, 1, job.documentId, token === 'writer' && target !== staff ? 'reader' : token)
      }
      assert.deepEqual(await search('empty'), [])
      await search('reader')
      await assert.rejects(request('reader', 'delete', first), { code: 'FORBIDDEN' })
      await assert.rejects(submit(first, 2, '거부되어야 합니다.', undefined, 'reader'), { code: 'FORBIDDEN' })
      await assert.rejects(request('writer', 'delete', second), { code: 'FORBIDDEN' })
      assert.equal((await status(first)).revision, 1)
    })

    await check('idempotent-submission-and-queue-dispatch-recovery', async () => {
      const target = address('dispatch')
      const text = '큐가 복구되면 같은 환불 규정을 색인합니다.'
      await host.controls.failEnqueueOnce()
      await assert.rejects(submit(target, 1, text), { code: 'QUEUE_UNAVAILABLE' })
      const pending = await status(target)
      assert.equal(pending?.state, 'pending')
      await visible(target, null)
      const [a, b] = await Promise.all([submit(target, 1, text), submit(target, 1, text)])
      assert.deepEqual(a, b)
      assert.equal(a.documentId, pending.documentId)
      assert.equal(a.jobId, pending.jobId)
      await settled(target, a.jobId)
      await host.controls.redeliver(a.jobId)
      await visible(target, 1, a.documentId)
    })

    await check('failed-replacement-keeps-complete-active-version-and-explicit-retry', async () => {
      const target = address('failed-edit')
      const initial = await submit(target, 1, '첫번째 환불 문단과 두번째 환불 문단이 있습니다.')
      const initialStatus = await settled(target, initial.jobId)
      const indexing = { ...initialStatus.indexing, chunkSize: 8 }
      const first = await submit(target, 2, '가'.repeat(7) + '📦' + '나'.repeat(16), indexing)
      await settled(target, first.jobId)
      const replacement = '새'.repeat(8) + 'FAIL-END'
      const gate = control.hold('FAIL-END')
      let latest
      try {
        latest = await submit(target, 3, replacement, indexing)
        await gate.entered()
        const pending = await status(target)
        assert.equal(pending.jobId, latest.jobId)
        assert.equal(pending.state, 'processing')
        await visible(target, 2, first.documentId)
        gate.release('fail')
        await settled(target, latest.jobId, 'failed')
        await visible(target, 2, first.documentId)
      } finally {
        gate.release()
      }
      const retry = await submit(target, 3, replacement, indexing)
      assert.deepEqual(retry, latest)
      await settled(target, retry.jobId, 'ready', 'writer', true)
      await visible(target, 3, retry.documentId)
    })

    await check('superseded-delivery-cannot-replace-newer-revision', async () => {
      const target = address('superseded-edit')
      const initial = await submit(target, 1, '예전 환불 규정')
      await settled(target, initial.jobId)
      const gate = control.hold('HOLD-EDIT')
      let older, newer
      try {
        older = await submit(target, 2, 'HOLD-EDIT 지연된 환불 규정')
        await gate.entered()
        await visible(target, 1, initial.documentId)
        newer = await submit(target, 3, '승인된 최신 환불 규정')
        await host.controls.redeliver(newer.jobId)
        await settled(target, newer.jobId)
        await visible(target, 3, newer.documentId)
      } finally {
        gate.release()
      }
      await host.controls.waitIdle(timeoutMs)
      await host.controls.redeliver(older.jobId)
      await settled(target, newer.jobId)
      await visible(target, 3, newer.documentId)
    })

    await check('deletion-survives-late-completion-and-redelivery', async () => {
      const target = address('deleted-edit')
      const other = address('deleted-edit', 'accept-b')
      const unchanged = await submit(other, 1, '다른 고객의 환불 조항', undefined, 'other')
      await settled(other, unchanged.jobId, 'ready', 'other')
      const original = await submit(target, 1, '삭제 대상 환불 조항')
      await settled(target, original.jobId)
      const gate = control.hold('HOLD-DELETE')
      let update
      try {
        update = await submit(target, 2, 'HOLD-DELETE 개정 중인 문서')
        await gate.entered()
        await request('writer', 'delete', target)
        assert.equal(await status(target), null)
        await visible(target, null)
      } finally {
        gate.release()
      }
      await host.controls.waitIdle(timeoutMs)
      await host.controls.redeliver(update.jobId)
      assert.equal(await status(target), null)
      await visible(target, null)
      await visible(other, 1, unchanged.documentId, 'other')
    })
  } finally {
    await host.close()
  }
  return { passed: checks.every(check => check.passed), checks }
}

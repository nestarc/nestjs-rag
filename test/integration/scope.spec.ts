import assert from 'node:assert/strict'
import { test } from 'node:test'
import { doc, input, scope } from '../support/data.ts'
import { createFixture } from '../support/fixture.ts'

const aSupport = doc('A', 'support')
const aHr = doc('A', 'hr')
const bSupport = doc('B', 'support')
const aReader = scope('A', ['support'], false)
const bReader = scope('B', ['support'], false)
const query = 'What is the refund period?'

const supportA = '[a] Refunds within 7 days.'
const hrA = '[hr] Staff refunds within 30 days.'
const supportB = '[b] Refunds within 14 days.'

type Fixture = Awaited<ReturnType<typeof createFixture>>

async function seedPolicies({ rag, queue }: Fixture) {
  for (const [target, text] of [
    [aSupport, supportA],
    [aHr, hrA],
    [bSupport, supportB],
  ] as const) {
    await rag.upsertDocument({
      scope: scope(target.tenantId, [target.knowledgeBaseId]),
      ...input(target, 1, text),
    })
  }
  await queue.drain()
}

// Compare every returned hit so an empty result or an extra foreign hit fails.
async function expectTopPolicy(
  rag: Fixture['rag'],
  reader: ReturnType<typeof scope>,
  target: ReturnType<typeof doc>,
  text: string,
) {
  const hits = await rag.retrieve({ scope: reader, query, topK: 1 })
  assert.equal(hits.length, 1)
  const [hit] = hits
  assert.equal(hit.tenantId, target.tenantId)
  assert.equal(hit.knowledgeBaseId, target.knowledgeBaseId)
  assert.equal(hit.sourceId, target.sourceId)
  assert.equal(hit.text, text)
  assert.equal(hit.revision, 1)
}

function hasCode(error: unknown, ...codes: string[]) {
  return typeof error === 'object' && error !== null && 'code' in error
    && typeof error.code === 'string' && codes.includes(error.code)
}

const scopeError = (error: unknown) => hasCode(error, 'SCOPE_REQUIRED', 'FORBIDDEN')
const targetError = (error: unknown) => hasCode(error, 'FORBIDDEN', 'DOCUMENT_NOT_FOUND')

test('S01 applies tenant and knowledge base permissions before topK', async (t) => {
  const fixture = await createFixture(t)
  await seedPolicies(fixture)
  await expectTopPolicy(fixture.rag, aReader, aSupport, supportA)
  await expectTopPolicy(fixture.rag, bReader, bSupport, supportB)
})

test('S02 rejects missing scope or tenant and never widens an empty grant', async (t) => {
  const fixture = await createFixture(t)
  const { rag, inspect } = fixture
  await seedPolicies(fixture)
  const before = await inspect.snapshot()

  for (const invalid of [undefined, { knowledgeBaseIds: ['support'], writable: true }]) {
    await assert.rejects(() => rag.retrieve({ scope: invalid, query, topK: 1 }), scopeError)
    await assert.rejects(() => rag.getDocumentStatus({ scope: invalid, ...aSupport }), scopeError)
    await assert.rejects(
      () => rag.upsertDocument({ scope: invalid, ...input(aSupport, 2, 'changed') }),
      scopeError,
    )
    await assert.rejects(() => rag.deleteDocument({ scope: invalid, ...aSupport }), scopeError)
  }

  // An app may reject a user with no grants outright or return no matches.
  const emptyGrant = scope('A', [], false)
  const empty = await rag.retrieve({ scope: emptyGrant, query, topK: 5 }).catch((error: unknown) => {
    if (scopeError(error)) return []
    throw error
  })
  assert.deepEqual(empty, [])
  assert.deepEqual(await inspect.snapshot(), before)
  await expectTopPolicy(rag, aReader, aSupport, supportA)
})

test('S03 enforces read-only grants and rejects writes outside the granted target', async (t) => {
  const fixture = await createFixture(t)
  const { rag, inspect } = fixture
  await seedPolicies(fixture)
  await expectTopPolicy(rag, aReader, aSupport, supportA)
  assert.ok(await rag.getDocumentStatus({ scope: aReader, ...aSupport }))
  assert.ok(await rag.getDocumentStatus({ scope: bReader, ...bSupport }))
  const before = await inspect.snapshot()

  await assert.rejects(
    () => rag.upsertDocument({ scope: aReader, ...input(aSupport, 2, 'changed') }),
    (error) => hasCode(error, 'FORBIDDEN'),
  )
  await assert.rejects(
    () => rag.deleteDocument({ scope: aReader, ...aSupport }),
    (error) => hasCode(error, 'FORBIDDEN'),
  )

  const aWriter = scope('A', ['support'])
  for (const foreign of [bSupport, aHr]) {
    const status = await rag.getDocumentStatus({ scope: aWriter, ...foreign }).catch((error: unknown) => {
      if (targetError(error)) return null
      throw error
    })
    assert.equal(status, null)
    await assert.rejects(
      () => rag.upsertDocument({ scope: aWriter, ...input(foreign, 2, 'changed') }),
      targetError,
    )
    await assert.rejects(() => rag.deleteDocument({ scope: aWriter, ...foreign }), targetError)
  }

  assert.deepEqual(await inspect.snapshot(), before)
  await expectTopPolicy(rag, aReader, aSupport, supportA)
  await expectTopPolicy(rag, scope('A', ['hr'], false), aHr, hrA)
  await expectTopPolicy(rag, bReader, bSupport, supportB)
})

test('S04 respects newly narrowed grants on the next search', async (t) => {
  const fixture = await createFixture(t)
  await seedPolicies(fixture)
  await expectTopPolicy(fixture.rag, scope('A', ['support', 'hr'], false), aHr, hrA)
  await expectTopPolicy(fixture.rag, aReader, aSupport, supportA)
  const hits = await fixture.rag.retrieve({ scope: aReader, query, topK: 10 })
  assert.deepEqual(hits.map((hit) => hit.text), [supportA])
})

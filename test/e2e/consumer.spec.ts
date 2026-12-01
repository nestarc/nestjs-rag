import { execFile } from 'node:child_process'
import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { promisify } from 'node:util'
import { withPackedConsumer } from './packed-app.ts'

const execute = promisify(execFile)

async function runConsumer(t: TestContext, scenario: 'answer' | 'retry') {
  await withPackedConsumer(async directory => {
    const { createDatabase, inspectPayload } = await import('../support/database.ts')
    const database = await createDatabase(t)
    await execute(process.execPath, ['scenario.mjs', scenario], {
      cwd: directory,
      env: {
        ...process.env,
        RAG_TEST_DATABASE_URL: database.databaseUrl,
      },
      timeout: 45_000,
      killSignal: 'SIGKILL',
    })
    if (scenario === 'retry') {
      for (const tenantId of ['A', 'B']) {
        const target = { tenantId, knowledgeBaseId: 'support', sourceId: 'manual/refund' }
        const counts = await inspectPayload(database.pool, target)
        assert.equal(counts.activeVersions, 1)
        assert.equal(counts.activeChunks, 1)
      }
    }
  })
}

test('E01 packed module indexes through Nest DI and cites only authorized evidence', async t => {
  await runConsumer(t, 'answer')
})

test('E02 the queue retries a transient indexing failure in the original tenant', async t => {
  await runConsumer(t, 'retry')
})

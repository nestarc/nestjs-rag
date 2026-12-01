import type { Pool, PoolClient } from 'pg'
import { createGate } from './controls.ts'

function isCommit(query: unknown) {
  const sql = typeof query === 'object' && query !== null && 'text' in query ? query.text : query
  return typeof sql === 'string' && /^\s*COMMIT(?:\s+(?:WORK|TRANSACTION))?\s*;?\s*$/i.test(sql)
}

// Attach this to the primary worker's pool before its first checkout. Readers
// and the redelivery worker have their own pools and continue while it waits.
export function createCommitControl(pool: Pool) {
  type CommitCheck = (client: PoolClient) => Promise<boolean>
  let pending: { gate: ReturnType<typeof createGate>, when?: CommitCheck } | undefined
  const observed = new WeakSet<PoolClient>()

  pool.on('acquire', client => {
    if (observed.has(client)) return
    observed.add(client)
    client.query = new Proxy(client.query, {
      apply(query, connection, args: unknown[]) {
        if (!pending || !isCommit(args[0])) return Reflect.apply(query, connection, args)
        const candidate = pending

        const callback = args.at(-1)
        const queryArgs = typeof callback === 'function' ? args.slice(0, -1) : args
        const operation = (async () => {
          try {
            // Read with the writer's transaction to distinguish publishing the
            // active revision from an earlier commit that only stages chunks.
            const matches = !candidate.when || await candidate.when(client)
            if (matches && pending === candidate) {
              pending = undefined
              await candidate.gate.wait()
            }
          } catch (error) {
            await client.query('ROLLBACK')
            throw error
          }
          return Reflect.apply(query, connection, queryArgs)
        })()

        if (typeof callback !== 'function') return operation
        void operation.then(result => callback(null, result), error => callback(error))
      },
    })
  })

  return {
    pool,
    holdNextCommit(when?: CommitCheck) {
      if (pending) throw new Error('A commit gate is already armed')
      const gate = createGate()
      pending = { gate, when }
      return gate
    },
  }
}

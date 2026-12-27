/**
 * @license
 * Copyright 2025 BrowserOS
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import type {
  Database as BunDatabase,
  Statement as BunStatement,
} from 'bun:sqlite'

/**
 * Bun prepares transaction and savepoint statements once and reuses them.
 * Those must stay open until the database closes.
 */
const TRANSACTION_CONTROL = /^\s*(BEGIN|COMMIT|ROLLBACK|SAVEPOINT|RELEASE)\b/i

/**
 * Finalizes statements that have run and every one left before close, so
 * Windows lets go of the file right after close(). A statement that stays
 * unfinalized keeps the file open, even after close() without `true`.
 */
export function trackStatements<Db extends BunDatabase>(sqlite: Db): Db {
  const live = new Map<BunStatement, () => void>()
  const finish = (statement: BunStatement) => {
    const finalize = live.get(statement)
    if (!finalize) return
    live.delete(statement)
    finalize()
  }
  const track = <Statement extends BunStatement>(
    statement: Statement,
    sql: string,
  ) => {
    if (live.has(statement)) return statement
    const finalize = statement.finalize.bind(statement)
    live.set(statement, finalize)
    statement.finalize = () => finish(statement)
    if (!TRANSACTION_CONTROL.test(sql)) {
      for (const method of ['run', 'all', 'get', 'values'] as const) {
        const call = statement[method].bind(statement) as (
          ...args: unknown[]
        ) => unknown
        statement[method] = ((...args: unknown[]) => {
          try {
            return call(...args)
          } finally {
            finish(statement)
          }
        }) as never
      }
    }
    return statement
  }
  const finalizeAll = () => {
    for (const statement of [...live.keys()]) finish(statement)
  }
  const prepare = sqlite.prepare
  sqlite.prepare = ((sql: string, ...rest: unknown[]) =>
    track(
      prepare.apply(sqlite, [sql, ...rest] as Parameters<typeof prepare>),
      sql,
    )) as typeof prepare
  const query = sqlite.query
  sqlite.query = ((sql: string, ...rest: unknown[]) =>
    track(
      query.apply(sqlite, [sql, ...rest] as Parameters<typeof query>),
      sql,
    )) as typeof query
  const close = sqlite.close.bind(sqlite)
  sqlite.close = ((throwOnError = true) => {
    finalizeAll()
    return close(throwOnError)
  }) as typeof sqlite.close
  return sqlite
}

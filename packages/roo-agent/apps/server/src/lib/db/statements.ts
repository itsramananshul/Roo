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
 * Finalizes statements once they have run and every one left before close,
 * so Windows lets go of the file right after close(). A statement that stays
 * unfinalized keeps the file open, even after close() without `true`.
 *
 * Statements from `query()` stay open for reuse by Bun's statement cache;
 * statements from `prepare()` run once and are finalized at once.
 */
export function trackStatements<Db extends BunDatabase>(sqlite: Db): Db {
  const live = new Map<BunStatement, () => void>()
  const originalFinalize = new WeakMap<BunStatement, () => void>()
  const wrapped = new WeakSet<BunStatement>()
  const finish = (statement: BunStatement) => {
    const finalize = live.get(statement)
    if (!finalize) return
    live.delete(statement)
    finalize()
  }
  const track = <Statement extends BunStatement>(
    statement: Statement,
    eager: boolean,
  ) => {
    if (live.has(statement)) return statement
    const finalize =
      originalFinalize.get(statement) ?? statement.finalize.bind(statement)
    originalFinalize.set(statement, finalize)
    live.set(statement, finalize)
    if (wrapped.has(statement)) return statement
    wrapped.add(statement)
    statement.finalize = () => finish(statement)
    for (const method of ['run', 'all', 'get', 'values'] as const) {
      const call = statement[method].bind(statement) as (
        ...args: unknown[]
      ) => unknown
      statement[method] = ((...args: unknown[]) => {
        try {
          return call(...args)
        } finally {
          if (eager) finish(statement)
        }
      }) as never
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
      true,
    )) as typeof prepare
  const query = sqlite.query
  sqlite.query = ((sql: string, ...rest: unknown[]) =>
    track(
      query.apply(sqlite, [sql, ...rest] as Parameters<typeof query>),
      false,
    )) as typeof query
  const close = sqlite.close.bind(sqlite)
  sqlite.close = ((throwOnError = false) => {
    finalizeAll()
    return close(throwOnError)
  }) as typeof sqlite.close
  return sqlite
}

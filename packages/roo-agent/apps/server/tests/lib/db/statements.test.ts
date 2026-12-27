/**
 * @license
 * Copyright 2025 BrowserOS
 */

import { Database } from 'bun:sqlite'
import { describe, expect, it } from 'bun:test'
import { trackStatements } from '../../../src/lib/db/statements'

describe('statements of a tracked database', () => {
  it('keeps a cached query reusable instead of preparing it again', () => {
    const sqlite = trackStatements(new Database(':memory:'))
    try {
      sqlite.exec('CREATE TABLE t (n INTEGER)')
      const insert = sqlite.query('INSERT INTO t (n) VALUES (?)')
      insert.run(1)
      insert.run(2)
      const count = sqlite.query('SELECT count(*) AS n FROM t')
      expect(count.get()).toEqual({ n: 2 })
      expect(count.isFinalized).toBe(false)
      expect(sqlite.query('SELECT count(*) AS n FROM t')).toBe(count)
      count.finalize()
      expect(count.isFinalized).toBe(true)
      expect(sqlite.query('SELECT count(*) AS n FROM t').get()).toEqual({
        n: 2,
      })
    } finally {
      sqlite.close()
    }
  })

  it('finalizes a prepared statement as soon as it has run', () => {
    const sqlite = trackStatements(new Database(':memory:'))
    try {
      const statement = sqlite.prepare('SELECT 1 AS one')
      expect(statement.get()).toEqual({ one: 1 })
      expect(statement.isFinalized).toBe(true)
    } finally {
      sqlite.close()
    }
  })

  it('finalizes a transaction-control statement as soon as it has run', () => {
    const sqlite = trackStatements(new Database(':memory:'))
    try {
      const begin = sqlite.prepare('BEGIN IMMEDIATE')
      begin.run()
      expect(begin.isFinalized).toBe(true)
      const commit = sqlite.prepare('COMMIT')
      commit.run()
      expect(commit.isFinalized).toBe(true)
    } finally {
      sqlite.close()
    }
  })

  it('finalizes statements still open when the database closes', () => {
    const sqlite = trackStatements(new Database(':memory:'))
    const query = sqlite.query('SELECT 1 AS one')
    expect(query.get()).toEqual({ one: 1 })
    expect(query.isFinalized).toBe(false)
    sqlite.close()
    expect(query.isFinalized).toBe(true)
  })
})

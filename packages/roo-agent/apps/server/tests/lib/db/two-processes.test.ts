import { afterEach, expect, it } from 'bun:test'
import { mkdtempSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { closeDb, initializeDb } from '../../../src/lib/db'

const dir = mkdtempSync(join(tmpdir(), 'roo-db-two-'))

afterEach(async () => {
  closeDb()
  // Windows keeps the closed database busy until its statements are collected.
  await rm(dir, { recursive: true, force: true }).catch(() => {})
})

it('waits for another Roo that is writing instead of failing', async () => {
  const dbPath = join(dir, 'roo.sqlite')
  initializeDb({ dbPath })
  closeDb()
  const other = Bun.spawn(
    [
      process.execPath,
      '-e',
      `const { Database } = require('bun:sqlite')
       const db = new Database(process.env.HELD_DB)
       db.exec('BEGIN IMMEDIATE')
       console.log('writing')
       setTimeout(() => { db.exec('COMMIT'); db.close() }, 400)`,
    ],
    {
      env: { ...process.env, HELD_DB: dbPath },
      stdout: 'pipe',
      windowsHide: true,
    },
  )
  await other.stdout.getReader().read()

  const { sqlite } = initializeDb({ dbPath })
  sqlite.exec("INSERT INTO remote_settings VALUES ('default', 0, 1)")

  expect(sqlite.query('SELECT id FROM remote_settings').all()).toHaveLength(1)
  await other.exited
})

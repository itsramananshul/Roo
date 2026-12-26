import { Database } from 'bun:sqlite'
import { afterEach, beforeEach, expect, it } from 'bun:test'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import {
  makeTemporaryFolder,
  TEMPORARY_FOLDER_KINDS,
} from '@roo/shared/private-folder'
import { readSqliteCopy } from '../../src/lib/browser-import/files'
import { removeTemporaryFolderLeftovers } from '../../src/lib/private-file-leftovers'

const HOUR_MS = 60 * 60_000
const DAY_MS = 24 * HOUR_MS
const FILES = resolve(import.meta.dir, '../../src/lib/browser-import/files.ts')

let base: string
let temp: string
const before = {
  TEMP: process.env.TEMP,
  TMP: process.env.TMP,
  TMPDIR: process.env.TMPDIR,
}

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'roo-leftover-test-'))
  temp = join(base, 'temp')
  mkdirSync(temp)
  for (const name of Object.keys(before)) process.env[name] = temp
})

afterEach(() => {
  for (const [name, value] of Object.entries(before)) {
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }
  rmSync(base, { recursive: true, force: true })
})

/** The number of a process that has ended. */
function endedPid(): number {
  return Bun.spawnSync([process.execPath, '--version'], { windowsHide: true })
    .pid
}

function folder(name: string, ageMs = 0): string {
  const path = join(temp, name)
  mkdirSync(path)
  writeFileSync(join(path, 'file'), 'fake')
  const changed = new Date(Date.now() - ageMs)
  utimesSync(path, changed, changed)
  return name
}

it('removes the copy of a browser database when Roo was stopped halfway', async () => {
  const source = join(base, 'Login Data')
  const original = new Database(source)
  original.run("CREATE TABLE logins AS SELECT 'fake' AS name")
  original.close()
  const script = join(base, 'import.ts')
  writeFileSync(
    script,
    `import { readSqliteCopy } from ${JSON.stringify(FILES)}
    await readSqliteCopy(${JSON.stringify(source)}, () => {
      console.log('reading')
      Bun.sleepSync(60_000)
    })`,
  )
  const roo = Bun.spawn([process.execPath, script], {
    env: { ...process.env },
    stdout: 'pipe',
    stderr: 'ignore',
    windowsHide: true,
  })
  await roo.stdout.getReader().read()
  const [left] = readdirSync(temp)
  expect(left).toMatch(/^roo-import-db-/)

  await removeTemporaryFolderLeftovers()
  expect(readdirSync(temp)).toEqual([left])

  roo.kill('SIGKILL')
  await roo.exited
  expect(existsSync(join(temp, left as string, 'db.sqlite'))).toBe(true)
  await removeTemporaryFolderLeftovers()
  expect(readdirSync(temp)).toEqual([])
}, 30_000)

it('removes the copy of a browser database when reading it fails', async () => {
  const source = join(base, 'Login Data')
  new Database(source).close()
  await expect(
    readSqliteCopy(source, (db) => db.query('SELECT * FROM logins').all()),
  ).rejects.toThrow()
  expect(readdirSync(temp)).toEqual([])
})

it('removes what a stopped Roo left, for every kind of folder', async () => {
  const pid = endedPid()
  for (const kind of TEMPORARY_FOLDER_KINDS) {
    folder(`roo-${kind}-${pid}-aB3xYz`)
    const now = basename(await makeTemporaryFolder(kind))
    expect(now).toStartWith(`roo-${kind}-${process.pid}-`)
    folder(now.replace(String(process.pid), String(pid)))
  }
  await removeTemporaryFolderLeftovers()
  const left = readdirSync(temp)
  // Only what this process is using itself.
  expect(left).toHaveLength(TEMPORARY_FOLDER_KINDS.length)
  for (const name of left) expect(name).toContain(`-${process.pid}-`)
})

it('goes by age when the name does not tell who made the folder', async () => {
  // Older versions gave no number.
  const recent = folder('roo-voice-aB3xYz', HOUR_MS)
  folder('roo-voice-old123', 2 * DAY_MS)
  // Another open Roo, or another program that got the number since.
  const other = folder(`roo-ocr-${process.ppid}-aB3xYz`, HOUR_MS)
  folder(`roo-ocr-${process.ppid}-old123`, 2 * DAY_MS)
  // This process got the number of the one that stopped.
  folder(`roo-compute-${process.pid}-aB3xYz`, HOUR_MS)
  await removeTemporaryFolderLeftovers()
  expect(readdirSync(temp).sort()).toEqual([other, recent].sort())
})

it('leaves everything else alone and follows no links', async () => {
  const pid = endedPid()
  const own = join(base, 'own')
  mkdirSync(own)
  writeFileSync(join(own, 'keep.txt'), 'keep')
  const others = [
    folder(`roo-password-import-${pid}-aB3xYz`, 2 * DAY_MS),
    folder('roo-compute-sandbox-aB3xYz', 2 * DAY_MS),
    folder('roo-voice-notes', 2 * DAY_MS),
    folder(`my-roo-voice-${pid}-aB3xYz`, 2 * DAY_MS),
  ]
  const file = `roo-voice-${pid}-file12`
  writeFileSync(join(temp, file), 'fake')
  const link = `roo-voice-${pid}-link12`
  symlinkSync(own, join(temp, link), 'junction')
  const inside = folder(`roo-compute-${pid}-aB3xYz`)
  symlinkSync(own, join(temp, inside, 'link'), 'junction')

  await removeTemporaryFolderLeftovers()
  expect(readdirSync(temp).sort()).toEqual([...others, file, link].sort())
  expect(readFileSync(join(own, 'keep.txt'), 'utf8')).toBe('keep')
})

it('goes on when one folder cannot be removed', async () => {
  const pid = endedPid()
  const stuck = folder(`roo-voice-${pid}-stuck1`)
  folder(`roo-ocr-${pid}-aB3xYz`)
  await removeTemporaryFolderLeftovers({
    remove: async (path) => {
      if (path.endsWith(stuck)) throw new Error('in use')
      rmSync(path, { recursive: true })
    },
  })
  expect(readdirSync(temp)).toEqual([stuck])
})

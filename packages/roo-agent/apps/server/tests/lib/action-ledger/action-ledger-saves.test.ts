import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import {
  ACTION_LEDGER_TTL_MS,
  ActionNotesLostError,
} from '@roo/browser-mcp/tools/action-ledger'
import { FileActionLedger } from '../../../src/lib/action-ledger/action-ledger-store'

const NOTE_ACTIONS = resolve(
  import.meta.dir,
  '../../__fixtures__/note-actions.ts',
)
const CALLER = 'conversation:c1'

let dir: string
let path: string
const children: ReturnType<typeof Bun.spawn>[] = []

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'roo-ledger-saves-'))
  path = join(dir, 'action-ledger.json')
})

afterEach(async () => {
  for (const child of children.splice(0)) {
    child.kill('SIGKILL')
    await child.exited
  }
  rmSync(dir, { recursive: true, force: true })
})

const note = (key: string, startedAt = Date.now()) => ({
  callerId: CALLER,
  key,
  label: 'Place order',
  site: 'https://shop.example',
  kind: 'click',
  startedAt,
})

/** The notes as another open Roo, or the next start, reads them. */
const open = (now?: () => number) => new FileActionLedger(path, { now })

const setAside = () =>
  readdirSync(dir)
    .filter((name) => name.includes('.corrupt-'))
    .map((name) => readFileSync(join(dir, name), 'utf8'))

describe('action notes on disk', () => {
  it('keep what two Roos on one folder write', async () => {
    const [one, two] = [open(), open()]
    await one.find(CALLER, 'none')
    await two.find(CALLER, 'none')
    await one.start(note('pay-1'))
    await two.start(note('pay-2'))
    await one.settle(CALLER, 'pay-1', 'done')
    expect(await open().find(CALLER, 'pay-1')).toMatchObject({ status: 'done' })
    expect(await open().find(CALLER, 'pay-2')).toBeDefined()
    // Each Roo sees the other's notes at once, not after a restart.
    expect(await two.find(CALLER, 'pay-1')).toMatchObject({ status: 'done' })
  })

  it('keep every action three processes write down at once', async () => {
    const names = ['a', 'b', 'c']
    const running = names.map((name) => {
      const child = Bun.spawn(
        [process.execPath, NOTE_ACTIONS, path, name, '5'],
        {
          stdin: 'pipe',
          stdout: 'pipe',
          stderr: 'inherit',
          windowsHide: true,
        },
      )
      children.push(child)
      return child
    })
    for (const child of running) await child.stdout.getReader().read()
    for (const child of running) {
      child.stdin.write('go\n')
      child.stdin.end()
    }
    expect(await Promise.all(running.map((child) => child.exited))).toEqual([
      0, 0, 0,
    ])
    for (const name of names) {
      for (let i = 0; i < 5; i++) {
        expect(await open().find(CALLER, `${name}${i}`)).toBeDefined()
      }
    }
  }, 30_000)

  it('let only one of two Roos start the same action', async () => {
    const answers = await Promise.all(
      [open(), open(), open()].map((ledger) =>
        ledger.start(note('pay'), { once: true }),
      ),
    )
    expect(answers.filter((prior) => prior === undefined)).toHaveLength(1)
    // Asked to repeat, the action is written down again.
    expect(await open().start(note('pay'))).toBeUndefined()
  })

  it('that are damaged never mean that nothing was done', async () => {
    const good = { ...note('kept'), status: 'done', updatedAt: Date.now() }
    const damaged = [
      '',
      '\0\0\0\0',
      '{"version":1,"entries":[{"key":',
      '{"version":1}',
      '[]',
      'null',
      JSON.stringify({ version: 1, entries: [good, { key: 'cut' }] }),
      JSON.stringify({ version: 1, entries: [good], notesLostAt: 'fake' }),
    ]
    for (const text of damaged) {
      writeFileSync(path, text)
      await expect(open().find(CALLER, 'pay')).rejects.toThrow(
        ActionNotesLostError,
      )
      await expect(open().start(note('pay'), { once: true })).rejects.toThrow(
        ActionNotesLostError,
      )
      // The user or the site said it was not done: written down as usual.
      await open().start(note('pay'))
      expect(await open().find(CALLER, 'pay')).toBeDefined()
      // Still true for every other action, also after a restart.
      await expect(open().start(note('buy'), { once: true })).rejects.toThrow(
        ActionNotesLostError,
      )
      const kept = await open()
        .find(CALLER, 'kept')
        .catch(() => undefined)
      expect(kept !== undefined).toBe(text.includes('"kept"'))
    }
    expect(setAside().sort()).toEqual([...damaged].sort())
  })

  it('that are damaged stop mattering when the lost ones would have expired', async () => {
    writeFileSync(path, 'damaged')
    const written = Date.now() - ACTION_LEDGER_TTL_MS + 60_000
    utimesSync(path, new Date(written), new Date(written))
    await open().start(note('pay'))
    await expect(open().find(CALLER, 'buy')).rejects.toThrow(
      ActionNotesLostError,
    )
    const later = () => Date.now() + 120_000
    expect(await open(later).find(CALLER, 'buy')).toBeUndefined()
    expect(await open(later).start(note('buy'), { once: true })).toBeUndefined()
  })

  it('that cannot be read or saved say so and are not replaced', async () => {
    // A folder in its place gives the error a held file gives on Windows.
    mkdirSync(path)
    await expect(open().find(CALLER, 'pay')).rejects.toThrow()
    await expect(open().start(note('pay'), { once: true })).rejects.toThrow()
    await expect(open().start(note('pay'))).rejects.toThrow()
    expect(setAside()).toEqual([])
  })
})

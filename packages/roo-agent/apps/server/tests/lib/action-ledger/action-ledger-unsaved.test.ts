import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test'
import {
  closeSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ActionNotesLostError } from '@roo/browser-mcp/tools/action-ledger'
import { FileActionLedger } from '../../../src/lib/action-ledger/action-ledger-store'

const CALLER = 'conversation:c1'
/** What `act` asks for in Full access. */
const FULL = { once: true, orInMemory: true }

let dir: string
let path: string
let diskFull: boolean
let ledger: FileActionLedger

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'roo-ledger-unsaved-'))
  path = join(dir, 'action-ledger.json')
  diskFull = true
  ledger = new FileActionLedger(path)
  const disk = ledger as unknown as { write(...args: unknown[]): Promise<void> }
  const write = disk.write.bind(ledger)
  spyOn(disk, 'write').mockImplementation(async (...args) => {
    if (diskFull) throw new Error('ENOSPC: no space left on device')
    await write(...args)
  })
})

afterEach(() => rmSync(dir, { recursive: true, force: true }))

const note = (key: string) => ({
  callerId: CALLER,
  key,
  label: 'Place order',
  site: 'https://shop.example',
  kind: 'click',
  startedAt: Date.now(),
})

/** The notes as the next start reads them. */
const afterRestart = () => new FileActionLedger(path)

describe('an action note that cannot be saved', () => {
  it('is kept in memory in Full access, and still stops a repeat', async () => {
    expect(await ledger.start(note('pay'), FULL)).toBe('in-memory')
    expect(await ledger.start(note('pay'), FULL)).toMatchObject({
      status: 'started',
    })
    await ledger.settle(CALLER, 'pay', 'done')
    expect(await ledger.start(note('pay'), FULL)).toMatchObject({
      status: 'done',
    })
    // The same chat, switched to Auto.
    expect(await ledger.start(note('pay'), { once: true })).toMatchObject({
      status: 'done',
    })
    // `repeat: true` works all the same.
    expect(await ledger.start(note('pay'), { orInMemory: true })).toBe(
      'in-memory',
    )
  })

  it('is saved with the next one once saving works again', async () => {
    await ledger.start(note('pay'), FULL)
    await ledger.settle(CALLER, 'pay', 'done')
    expect(await afterRestart().find(CALLER, 'pay')).toBeUndefined()
    diskFull = false
    expect(await ledger.start(note('other'), FULL)).toBeUndefined()
    expect(await afterRestart().find(CALLER, 'pay')).toMatchObject({
      status: 'done',
    })
    // From here on the file alone counts.
    await afterRestart().discard(CALLER, 'pay')
    expect(await ledger.find(CALLER, 'pay')).toBeUndefined()
  })

  it('does not end what another open Roo began later', async () => {
    diskFull = false
    await ledger.start(note('pay'), FULL)
    diskFull = true
    await ledger.discard(CALLER, 'pay')
    await Bun.sleep(5)
    // Asked to do it again there.
    await afterRestart().start(note('pay'))
    diskFull = false
    await ledger.start(note('other'), FULL)
    expect(await afterRestart().find(CALLER, 'pay')).toMatchObject({
      status: 'started',
    })
  })

  it('is forgotten when the action never ran', async () => {
    await ledger.start(note('pay'), FULL)
    await ledger.discard(CALLER, 'pay')
    expect(await ledger.start(note('pay'), FULL)).toBe('in-memory')
  })

  it('lets one of two calls at the same moment through', async () => {
    const answers = await Promise.all([
      ledger.start(note('pay'), FULL),
      ledger.start(note('pay'), FULL),
    ])
    expect(answers.filter((answer) => answer === 'in-memory')).toHaveLength(1)
  })

  it('does not hide what the saved notes say', async () => {
    diskFull = false
    await ledger.start(note('pay'), FULL)
    diskFull = true
    expect(await ledger.start(note('pay'), FULL)).toMatchObject({
      status: 'started',
    })
    writeFileSync(path, 'damaged')
    await expect(ledger.start(note('buy'), FULL)).rejects.toThrow(
      ActionNotesLostError,
    )
    expect(await ledger.start(note('buy'), { orInMemory: true })).toBe(
      'in-memory',
    )
  })

  it('leaves an action in doubt when the saved notes cannot be read', async () => {
    mkdirSync(path)
    await expect(ledger.start(note('pay'), FULL)).rejects.toThrow(
      ActionNotesLostError,
    )
    expect(await ledger.start(note('pay'), { orInMemory: true })).toBe(
      'in-memory',
    )
    expect(await ledger.start(note('pay'), FULL)).toMatchObject({
      status: 'started',
    })
  })

  for (const [kind, spoil] of [
    ['unreadable', () => mkdirSync(path)],
    ['damaged', () => writeFileSync(path, 'damaged')],
  ] as const) {
    for (const full of [true, false]) {
      it(`goes on in Full access when the saved notes are ${kind} (disk full: ${full})`, async () => {
        diskFull = full
        spoil()
        let doubts = 0
        const start = (key: string) =>
          ledger.start(note(key), { ...FULL, onNotesLost: () => doubts++ })
        const kept = kind === 'unreadable' || full ? 'in-memory' : undefined
        // Of two at the same moment, one runs.
        const answers = await Promise.all([start('pay'), start('pay')])
        expect(answers).toEqual([
          kept,
          expect.objectContaining({ key: 'pay', status: 'started' }),
        ])
        expect(doubts).toBe(1)
        expect(await start('buy')).toBe(kept)
        expect(doubts).toBe(2)
        await ledger.settle(CALLER, 'pay', 'done')
        expect(await start('pay')).toMatchObject({ status: 'done' })
        expect(doubts).toBe(2)
        // What was there is never lost: untouched, or copied before the save.
        const names = readdirSync(dir).filter((name) => !name.endsWith('.lock'))
        if (kind === 'unreadable') {
          expect(readdirSync(path)).toEqual([])
          expect(names).toEqual(['action-ledger.json'])
        } else {
          const texts = names.map((name) =>
            readFileSync(join(dir, name), 'utf8'),
          )
          expect(texts).toContain('damaged')
          expect(texts).toHaveLength(full ? 1 : 2)
        }
      })
    }
  }

  it('is known outside Full access too, even when the file cannot be read', async () => {
    // Auto, after the user said yes to going on without a saved note.
    expect(await ledger.start(note('pay'), { orInMemory: true })).toBe(
      'in-memory',
    )
    mkdirSync(path) // Stands for a file another program holds.
    expect(await ledger.start(note('pay'), { once: true })).toMatchObject({
      status: 'started',
    })
  })

  it('is told apart from one on another thing, saved or not', async () => {
    const on = (self: string, others: string[]) => ({
      ...note(`page|${self}`),
      place: { group: 'page', around: [self, 'list'], self, others },
    })
    const [ann, bob] = [on('ann', ['bob']), on('bob', ['ann'])]
    // Ann after a failed attempt: another text, and Bob is gone.
    const changed = on('ann, try again', [])
    for (const full of [true, false]) {
      diskFull = full
      ledger = full ? ledger : new FileActionLedger(path)
      await ledger.start(ann, FULL)
      const next = full ? ledger : afterRestart()
      expect(await next.start(changed, FULL)).toMatchObject({ key: ann.key })
      expect(await next.start(bob, FULL)).toBe(full ? 'in-memory' : undefined)
    }
  })

  it('fails the start outside Full access', async () => {
    for (const once of [true, false]) {
      await expect(ledger.start(note('pay'), { once })).rejects.toThrow(
        'ENOSPC',
      )
    }
    expect(await ledger.find(CALLER, 'pay')).toBeUndefined()
  })

  it.skipIf(process.platform !== 'win32')(
    'is kept in memory while another program has the file open',
    async () => {
      diskFull = false
      await ledger.start(note('first'), FULL)
      const file = openSync(path, 'r')
      try {
        expect(await ledger.start(note('pay'), FULL)).toBe('in-memory')
      } finally {
        closeSync(file)
      }
      await ledger.settle(CALLER, 'pay', 'done')
      expect(await afterRestart().find(CALLER, 'pay')).toMatchObject({
        status: 'done',
      })
    },
  )
})

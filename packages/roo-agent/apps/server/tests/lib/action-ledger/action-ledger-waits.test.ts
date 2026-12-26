import { Database } from 'bun:sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import {
  closeSync,
  mkdtempSync,
  openSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { FileActionLedger } from '../../../src/lib/action-ledger/action-ledger-store'

const CALLER = 'conversation:c1'
const FULL = { once: true, orInMemory: true }
/** "Well under a second" for one action, both its notes together. */
const SHORT_MS = 500
/** The first save that fails, with some room for a busy computer. */
const FIRST_MS = 4_500

let dir: string
let path: string
let ledger: FileActionLedger
let endFault: (() => void) | undefined

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'roo-ledger-waits-'))
  path = join(dir, 'action-ledger.json')
  ledger = new FileActionLedger(path)
  await ledger.start(note('before'), FULL)
})

afterEach(() => {
  endFault?.()
  endFault = undefined
  rmSync(dir, { recursive: true, force: true })
})

const note = (key: string) => ({
  callerId: CALLER,
  key,
  label: 'Place order',
  site: 'https://shop.example',
  kind: 'click',
  startedAt: Date.now(),
})

/** Another open Roo, or the next start. */
const otherRoo = () => new FileActionLedger(path)

/** One order: noted, clicked, and noted how it ended. */
async function order(key: string): Promise<number> {
  const began = performance.now()
  await ledger.start(note(key), FULL)
  await ledger.settle(CALLER, key, 'done')
  return performance.now() - began
}

async function until(done: () => Promise<boolean>, ms: number): Promise<void> {
  const giveUpAt = performance.now() + ms
  while (!(await done())) {
    if (performance.now() > giveUpAt) throw new Error('Timed out')
    await Bun.sleep(20)
  }
}

const faults = [
  {
    name: 'another program has the file open',
    // Only Windows refuses to replace such a file.
    here: process.platform === 'win32',
    begin: () => {
      const file = openSync(path, 'r')
      return () => closeSync(file)
    },
  },
  {
    name: 'another Roo hangs while it saves',
    here: true,
    begin: () => {
      const lock = new Database(`${path}.lock`)
      lock.run('BEGIN IMMEDIATE')
      return () => lock.close()
    },
  },
]

for (const fault of faults) {
  describe.if(fault.here)(`action notes while ${fault.name}`, () => {
    beforeEach(() => {
      endFault = fault.begin()
    })
    const end = () => {
      endFault?.()
      endFault = undefined
    }

    it('make only the first action wait, and are all saved afterwards', async () => {
      expect(await order('first')).toBeLessThan(FIRST_MS)
      for (const key of ['a', 'b', 'c']) {
        expect(await order(key)).toBeLessThan(SHORT_MS)
      }
      const together = performance.now()
      await Promise.all(['d', 'e', 'f', 'g'].map(order))
      expect(performance.now() - together).toBeLessThan(1_000)
      // Every one of them still stops a repeat, as quickly.
      const again = performance.now()
      expect(await ledger.start(note('b'), FULL)).toMatchObject({
        status: 'done',
      })
      expect(performance.now() - again).toBeLessThan(SHORT_MS)

      end()
      // Nothing else has to happen: they are saved in the background.
      await until(
        async () => (await otherRoo().find(CALLER, 'g'))?.status === 'done',
        2_000,
      )
      for (const key of ['first', 'a', 'b', 'c', 'd', 'e', 'f']) {
        expect(await otherRoo().find(CALLER, key)).toMatchObject({
          status: 'done',
        })
      }
      expect(await otherRoo().find(CALLER, 'before')).toBeDefined()
    }, 20_000)

    it('do not add up when four fail at once', async () => {
      const began = performance.now()
      await Promise.all(['a', 'b', 'c', 'd'].map(order))
      expect(performance.now() - began).toBeLessThan(FIRST_MS)
      end()
      await until(
        async () => (await otherRoo().find(CALLER, 'd'))?.status === 'done',
        2_000,
      )
    }, 30_000)

    it('are saved as usual again with the first action after it', async () => {
      await order('first')
      end()
      expect(await ledger.start(note('next'), FULL)).toBeUndefined()
      const two = otherRoo()
      expect(await two.find(CALLER, 'first')).toMatchObject({ status: 'done' })
      expect(await two.find(CALLER, 'next')).toBeDefined()
      // Both Roos see each other's notes.
      expect(await two.start(note('theirs'), FULL)).toBeUndefined()
      expect(await ledger.start(note('theirs'), FULL)).toMatchObject({
        status: 'started',
      })
    }, 20_000)

    it('still say how an action ended that was noted before', async () => {
      await order('first')
      await ledger.settle(CALLER, 'before', 'done')
      const never = note('never ran')
      await ledger.start(never, FULL)
      await ledger.discard(CALLER, never.key)
      expect(await ledger.find(CALLER, never.key)).toBeUndefined()
      end()
      await until(
        async () =>
          (await otherRoo().find(CALLER, 'before'))?.status === 'done',
        2_000,
      )
      expect(await otherRoo().find(CALLER, never.key)).toBeUndefined()
    }, 20_000)

    it('refuse quickly in Auto, until saving works', async () => {
      await expect(
        ledger.start(note('first'), { once: true }),
      ).rejects.toThrow()
      const began = performance.now()
      await expect(ledger.start(note('pay'), { once: true })).rejects.toThrow()
      expect(performance.now() - began).toBeLessThan(SHORT_MS)
      end()
      expect(await ledger.start(note('pay'), { once: true })).toBeUndefined()
      expect(await otherRoo().find(CALLER, 'pay')).toBeDefined()
      expect(await otherRoo().find(CALLER, 'first')).toBeUndefined()
    }, 30_000)
  })
}

it.skipIf(process.platform !== 'win32')(
  'a damaged file that cannot be replaced is set aside once',
  async () => {
    writeFileSync(path, 'damaged')
    const file = openSync(path, 'r')
    try {
      for (const key of ['a', 'b', 'c']) {
        await ledger.start(note(key), { orInMemory: true })
        await ledger.settle(CALLER, key, 'done')
      }
      await Bun.sleep(1_500) // Also tried again in the background.
    } finally {
      closeSync(file)
    }
    await until(
      () =>
        otherRoo()
          .find(CALLER, 'c')
          .then((saved) => saved?.status === 'done')
          .catch(() => false),
      2_000,
    )
    const copies = readdirSync(dir).filter((name) => name.includes('.corrupt-'))
    expect(copies).toHaveLength(1)
  },
  20_000,
)

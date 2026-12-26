import { Database } from 'bun:sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { act } from '@roo/browser-mcp/tools/act'
import { createFakeBrowser } from '@roo/browser-mcp/tools/fake-browser.test-support'
import { executeTool } from '@roo/browser-mcp/tools/framework'
import { FileActionLedger } from '../../../src/lib/action-ledger/action-ledger-store'

const SHOP = 'https://shop.example/cart'
const NOTE = {
  callerId: 'conversation:c1',
  key: 'order',
  label: 'Place order',
  site: 'https://shop.example',
  kind: 'click',
}

let dir: string
let path: string
let ledger: FileActionLedger
let lock: Database | undefined

/** Another Roo that hangs while it saves. */
function hold(): void {
  lock = new Database(`${path}.lock`)
  lock.run('BEGIN IMMEDIATE')
}

function release(): void {
  lock?.close()
  lock = undefined
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'roo-ledger-stop-'))
  path = join(dir, 'action-ledger.json')
  ledger = new FileActionLedger(path)
})

afterEach(() => {
  release()
  rmSync(dir, { recursive: true, force: true })
})

const stopped = () => new DOMException('Stopped', 'AbortError')

describe('Stop while the note of an order waits for another Roo', () => {
  for (const { mode, fullAccess, freedAfter } of [
    { mode: 'Full access', fullAccess: true, freedAfter: undefined },
    { mode: 'Full access', fullAccess: true, freedAfter: 1_200 },
    { mode: 'Auto', fullAccess: false, freedAfter: 1_200 },
  ]) {
    it(`means no order in ${mode} (freed after ${freedAfter ?? 'never'})`, async () => {
      const fake = createFakeBrowser({
        [SHOP]:
          '<html><body><button data-ref="e1">Place order</button></body></html>',
      })
      const page = fake.open(SHOP)
      hold()
      const stop = new AbortController()
      setTimeout(() => stop.abort(stopped()), 400)
      if (freedAfter) setTimeout(release, freedAfter)
      await expect(
        executeTool(
          act,
          { page, kind: 'click', ref: 'e1', diff: 'none' },
          {
            session: fake.session,
            actionLedger: ledger,
            fullAccess,
            signal: stop.signal,
          },
        ),
      ).rejects.toThrow('Stopped')
      // Longer than the whole wait for the other Roo.
      await Bun.sleep(freedAfter ? 1_500 : 3_500)
      expect(fake.inputCalls).toEqual([])
      release()
      // And nothing says it was ordered: the next try goes through.
      const again = await executeTool(
        act,
        { page, kind: 'click', ref: 'e1', diff: 'none' },
        { session: fake.session, actionLedger: ledger, fullAccess },
      )
      expect(again.isError).toBeFalsy()
      expect(fake.inputCalls).toHaveLength(1)
    }, 15_000)
  }

  it('ends the wait at once and does not count as a failed save', async () => {
    hold()
    const stop = new AbortController()
    setTimeout(() => stop.abort(stopped()), 200)
    const began = performance.now()
    await expect(
      ledger.start(
        { ...NOTE, startedAt: Date.now() },
        { once: true, orInMemory: true, signal: stop.signal },
      ),
    ).rejects.toThrow('Stopped')
    expect(performance.now() - began).toBeLessThan(700)
    // The next one still gets the full wait: its note reaches the disk.
    setTimeout(release, 800)
    expect(
      await ledger.start(
        { ...NOTE, startedAt: Date.now() },
        { once: true, orInMemory: true },
      ),
    ).toBeUndefined()
    expect(
      await new FileActionLedger(path).find(NOTE.callerId, NOTE.key),
    ).toBeDefined()
  }, 10_000)
})

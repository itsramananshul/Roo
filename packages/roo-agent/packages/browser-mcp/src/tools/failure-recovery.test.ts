import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { BrowserSession } from '@roo/browser-core/core/session'
import { z } from 'zod/v4'
import {
  FAILURE_RECOVERY_LIMITS,
  formatRecoverySnapshot,
  isStaleTargetFailure,
} from './failure-recovery'
import { defineTool, errorResult, executeTool } from './framework'

let rooDir = ''
let previousRooDir: string | undefined

beforeAll(() => {
  previousRooDir = process.env.ROO_DIR
  rooDir = mkdtempSync(join(tmpdir(), 'failure-recovery-test-'))
  process.env.ROO_DIR = rooDir
})

afterAll(() => {
  if (previousRooDir === undefined) delete process.env.ROO_DIR
  else process.env.ROO_DIR = previousRooDir
  rmSync(rooDir, { recursive: true, force: true })
})

function sessionWithSnapshot(text: string) {
  let snapshots = 0
  const session = {
    observe: () => ({
      snapshot: async () => {
        snapshots += 1
        return { text }
      },
    }),
    pages: {
      getInfo: () => ({ url: 'https://shop.test/cart' }),
      getTabId: () => undefined,
    },
  } as unknown as BrowserSession
  return { session, snapshots: () => snapshots }
}

const failingAct = (message: string) =>
  defineTool({
    name: 'act',
    description: 'test act',
    input: z.object({ page: z.number().int(), ref: z.string() }).strict(),
    handler: async () => {
      throw new Error(message)
    },
  })

function textOf(result: { content: Array<{ type: string; text?: string }> }) {
  return result.content.map((item) => item.text ?? '').join('\n')
}

describe('failure recovery', () => {
  it('appends a fresh snapshot when act fails on a stale ref', async () => {
    const fake = sessionWithSnapshot('- button "Checkout" [ref=e41]')
    const result = await executeTool(
      failingAct('Unknown ref e12; take a new snapshot.'),
      { page: 3, ref: 'e12' },
      { session: fake.session },
    )

    expect(result.isError).toBe(true)
    const text = textOf(result)
    expect(text).toContain('act failed: Unknown ref e12')
    expect(text).toContain('[Page 3 fresh snapshot after the failure')
    expect(text).toContain('[ref=e41]')
    expect(fake.snapshots()).toBe(1)
  })

  it('quotes the address the fresh snapshot came from, not the cached tab address', async () => {
    const session = {
      observe: () => ({
        snapshot: async () => ({
          text: '- button "Pay" [ref=e2]',
          url: 'https://shop.test/checkout/pay',
        }),
      }),
      pages: {
        getInfo: () => ({ url: 'https://shop.test/cart' }),
        getTabId: () => undefined,
      },
    } as unknown as BrowserSession
    const result = await executeTool(
      failingAct('Unknown ref e9; take a new snapshot.'),
      { page: 3, ref: 'e9' },
      { session },
    )
    const text = textOf(result)
    expect(text).toContain('origin=https://shop.test/checkout/pay')
    expect(text).not.toContain('origin=https://shop.test/cart')
  })

  it('also recovers from an error result the handler returns', async () => {
    const fake = sessionWithSnapshot('- link "Home" [ref=e2]')
    const marks = defineTool({
      name: 'act',
      description: 'test act',
      input: z.object({ page: z.number().int() }).strict(),
      handler: async () =>
        errorResult(
          'act: the page navigated since the last screenshot_marks, so its marks are stale.',
        ),
    })
    const result = await executeTool(
      marks,
      { page: 1 },
      { session: fake.session },
    )
    expect(textOf(result)).toContain('[ref=e2]')
  })

  it('leaves other failures and other tools alone', async () => {
    const fake = sessionWithSnapshot('- button "x" [ref=e1]')
    const refused = await executeTool(
      failingAct('kind=select needs a value'),
      { page: 1, ref: 'e1' },
      { session: fake.session },
    )
    expect(textOf(refused)).not.toContain('fresh snapshot')

    const reader = defineTool({
      name: 'read',
      description: 'test read',
      input: z.object({ page: z.number().int() }).strict(),
      handler: async () => {
        throw new Error('Element not found in DOM. Take a new snapshot.')
      },
    })
    const read = await executeTool(
      reader,
      { page: 1 },
      { session: fake.session },
    )
    expect(textOf(read)).not.toContain('fresh snapshot')
    expect(fake.snapshots()).toBe(0)
  })

  it('reports the failure alone when no snapshot can be taken', async () => {
    const session = {
      observe: () => ({
        snapshot: async () => {
          throw new Error('Target closed')
        },
      }),
      pages: { getInfo: () => undefined, getTabId: () => undefined },
    } as unknown as BrowserSession
    const result = await executeTool(
      failingAct('Element not found in DOM. Take a new snapshot.'),
      { page: 1, ref: 'e1' },
      { session },
    )
    expect(result.isError).toBe(true)
    expect(textOf(result)).toBe(
      'act failed: Element not found in DOM. Take a new snapshot.',
    )
  })

  it('bounds a large snapshot and spills the full tree to a file', async () => {
    const line = '- listitem "Product row with a long name" [ref=e100]'
    const tree = Array.from({ length: 1_000 }, () => line).join('\n')
    const text = await formatRecoverySnapshot(2, tree, 'https://shop.test')

    expect(text.length).toBeLessThan(
      FAILURE_RECOVERY_LIMITS.SNAPSHOT_INLINE_CHARS + 1_000,
    )
    expect(text).toContain(`of ${tree.length} chars; the full tree is in:`)
    // Cut on a line boundary: no half ref.
    expect(text).not.toMatch(/\[ref=e1?0?\n/)
  })

  it('does not split an emoji when the snapshot has no line break', async () => {
    const tree = `${'a'.repeat(5_999)}😀${'b'.repeat(100)}`
    const text = await formatRecoverySnapshot(2, tree, 'https://shop.test')
    expect(
      new TextDecoder().decode(new TextEncoder().encode(text)) === text,
    ).toBe(true)
    expect(text).toContain(`of ${tree.length} chars`)
  })

  it('recognizes the browser-core stale-target messages', () => {
    expect(isStaleTargetFailure('Unknown ref e5; take a new snapshot.')).toBe(
      true,
    )
    expect(
      isStaleTargetFailure('Element not found in DOM. Take a new snapshot.'),
    ).toBe(true)
    expect(isStaleTargetFailure('No node with given id found')).toBe(true)
    expect(isStaleTargetFailure('Timed out waiting for dialog')).toBe(false)
  })
})

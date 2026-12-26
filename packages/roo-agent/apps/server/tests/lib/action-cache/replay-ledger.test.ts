/**
 * @license
 * Copyright 2026 Roo contributors
 */

import { describe, expect, it } from 'bun:test'
import { act } from '@roo/browser-mcp/tools/act'
import { MemoryActionLedger } from '@roo/browser-mcp/tools/action-ledger'
import { executeTool } from '@roo/browser-mcp/tools/framework'
import { replayPage } from './replay-page.test-support'

const BUTTONS = { order: 'Place order', receipt: 'Print receipt' }

async function shop() {
  const did: string[] = []
  const page = await replayPage(BUTTONS, ['order', 'receipt'], (id) => {
    did.push(id)
  })
  const ctx = { actionLedger: new MemoryActionLedger() }
  return { did, page, ctx }
}

describe('a replay that places an order', () => {
  it('does not place it again when it is started over', async () => {
    const { did, page, ctx } = await shop()
    await page.replay({}, ctx)
    expect(did).toEqual(['order', 'receipt'])

    const again = await page.replay({}, ctx)
    expect(did).toEqual(['order', 'receipt'])
    expect(again.text).toContain('this looks like a repeat of "Place order"')
    expect(again.text).toContain('resumeFrom=2')
    expect(again.structured).toMatchObject({
      replay: { stoppedAt: { step: 1, reason: 'refused' } },
    })
    expect(page.recorder.isRecording('c1')).toBe(false)

    await page.replay({ resumeFrom: 2 }, ctx)
    expect(did).toEqual(['order', 'receipt', 'receipt'])
  })

  it('shares its notes with act, both ways', async () => {
    const first = await shop()
    const click = ({ page, ctx }: typeof first) =>
      executeTool(
        act,
        { page: page.page, kind: 'click', ref: 'order', diff: 'none' },
        { session: page.session, ...ctx },
      )
    await first.page.replay({}, first.ctx)
    expect((await click(first)).isError).toBe(true)
    expect(first.did).toEqual(['order', 'receipt'])

    const second = await shop()
    expect((await click(second)).isError).toBeUndefined()
    await second.page.replay({}, second.ctx)
    expect(second.did).toEqual(['order'])
  })

  it('does not place it after the access mode became stricter', async () => {
    const { did, page, ctx } = await shop()
    const mode = { stricterAccessMode: () => 'Manual' }
    const { text } = await page.replay({}, { ...ctx, ...mode })
    expect(text).toContain('changed the access mode to Manual')
    expect(did).toEqual([])
  })
})

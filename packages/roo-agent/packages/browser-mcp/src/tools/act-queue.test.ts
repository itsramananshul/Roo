import { describe, expect, it } from 'bun:test'
import type { BrowserSession } from '@roo/browser-core/core/session'
import { act } from './act'
import { takeActTurn } from './act-queue'
import { executeTool } from './framework'

/** Pages whose fields take text one letter at a time, as a real page does. */
function typingSession() {
  const typed: Record<number, string> = { 1: '', 2: '' }
  const session = {
    input: (page: number) => ({
      type: async (text: string) => {
        for (const letter of text) {
          await Bun.sleep(1)
          typed[page] += letter
        }
      },
      readFocusedField: async () => null,
    }),
    pages: {
      getInfo: (page: number) => ({
        url: 'https://x.test',
        targetId: `t${page}`,
      }),
    },
  } as unknown as BrowserSession
  const type = (page: number, text: string) =>
    executeTool(act, { page, kind: 'type', text, diff: 'none' }, { session })
  return { typed, type }
}

describe('acts sent together', () => {
  it('take turns on one page, so their text does not mix', async () => {
    const { typed, type } = typingSession()
    await Promise.all([type(1, 'first '), type(2, 'other'), type(1, 'second')])
    expect(typed).toEqual({ 1: 'first second', 2: 'other' })
  })

  it('go on after one that failed or was stopped while it hung', async () => {
    const failed = takeActTurn('p', undefined, async () => {
      throw new Error('gone')
    })
    const stop = new AbortController()
    takeActTurn('p', stop.signal, () => new Promise(() => {}))
    const next = takeActTurn('p', undefined, async () => 'ran')
    await expect(failed).rejects.toThrow('gone')
    stop.abort()
    expect(await next).toBe('ran')
  })
})

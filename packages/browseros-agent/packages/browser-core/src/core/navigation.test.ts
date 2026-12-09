import { describe, expect, it } from 'bun:test'
import type { ProtocolApi } from '@browseros/cdp-protocol/protocol-api'
import { waitForLoad } from './navigation'

/** Page whose readyState reads come from `states` (the last one repeats). */
function pageSession(states: Array<string | Error | 'hang'>) {
  let reads = 0
  return {
    session: {
      Runtime: {
        evaluate: async () => {
          const next = states[Math.min(reads++, states.length - 1)]
          if (next === 'hang') return new Promise(() => {})
          if (next instanceof Error) throw next
          return {
            result: { value: { readyState: next, url: 'https://slow.test/' } },
          }
        },
      },
    } as unknown as ProtocolApi,
    reads: () => reads,
  }
}

describe('waitForLoad', () => {
  it('returns control with the load state instead of giving up silently', async () => {
    const page = pageSession(['loading', 'interactive'])
    const state = await waitForLoad(page.session, { returnAfterMs: 400 })
    expect(state).toEqual({
      complete: false,
      readyState: 'interactive',
      url: 'https://slow.test/',
    })
  })

  it('with only a signal, keeps waiting until the page completes', async () => {
    const page = pageSession(['loading', 'loading', 'loading', 'complete'])
    const state = await waitForLoad(page.session, {
      signal: new AbortController().signal,
    })
    expect(state.complete).toBe(true)
    expect(page.reads()).toBe(4)
  })

  it('ends on Stop', async () => {
    const controller = new AbortController()
    const waiting = waitForLoad(pageSession(['loading']).session, {
      signal: controller.signal,
    })
    setTimeout(() => controller.abort(), 100)
    await expect(waiting).rejects.toThrow()
  })

  it('stops at a dialog instead of hanging on a frozen page', async () => {
    let fire = () => {}
    const started = Date.now()
    const waiting = waitForLoad(
      pageSession(['loading', 'hang']).session,
      { signal: new AbortController().signal },
      (listener) => {
        fire = listener
        return () => {}
      },
    )
    setTimeout(() => fire(), 300)
    const state = await waiting
    expect(state).toMatchObject({ complete: false, dialog: true })
    expect(Date.now() - started).toBeLessThan(2_000)
  })

  it('keeps polling through a torn-down context but not a closed tab', async () => {
    const reloaded = pageSession([
      new Error('CDP error: Execution context was destroyed.'),
      'complete',
    ])
    expect(
      (await waitForLoad(reloaded.session, { returnAfterMs: 5_000 })).complete,
    ).toBe(true)
    const closed = pageSession([
      new Error('CDP error: Session with given id not found.'),
    ])
    await expect(
      waitForLoad(closed.session, { signal: new AbortController().signal }),
    ).rejects.toThrow('Session with given id not found')
  })
})

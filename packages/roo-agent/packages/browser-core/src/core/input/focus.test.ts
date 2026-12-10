import { describe, expect, it } from 'bun:test'
import type { ProtocolApi } from '@roo/cdp-protocol/protocol-api'
import { forgetInputFocus } from './focus'
import { dispatchClick, dispatchHover, dispatchScroll } from './mouse'

/**
 * A hidden tab as Chromium 155 headless behaves: mouse moves take ~5 s and a
 * wheel event is never acknowledged, until focus emulation is on.
 */
function hiddenTab() {
  const calls: string[] = []
  let focus = false
  const session = {
    Emulation: {
      setFocusEmulationEnabled: async ({ enabled }: { enabled: boolean }) => {
        calls.push(`focus ${enabled}`)
        focus = enabled
      },
    },
    Input: {
      dispatchMouseEvent: async (event: { type: string }) => {
        calls.push(event.type)
        if (focus) return {}
        if (event.type === 'mouseWheel') return new Promise(() => {})
        if (event.type === 'mouseMoved') await Bun.sleep(5_000)
        return {}
      },
    },
  }
  return { session: session as unknown as ProtocolApi, calls, raw: session }
}

const within = <T>(work: Promise<T>, ms: number) =>
  Promise.race([work.then(() => 'done'), Bun.sleep(ms).then(() => 'stuck')])

describe('mouse input in a hidden tab', () => {
  it('turns focus emulation on once, before the first event, so input is answered', async () => {
    const tab = hiddenTab()
    expect(await within(dispatchScroll(tab.session, 5, 5, 0, 100), 500)).toBe(
      'done',
    )
    expect(
      await within(dispatchClick(tab.session, 5, 5, 'left', 1, 0), 500),
    ).toBe('done')
    expect(await within(dispatchHover(tab.session, 6, 6), 500)).toBe('done')
    expect(tab.calls.filter((call) => call.startsWith('focus'))).toEqual([
      'focus true',
    ])
    expect(tab.calls[0]).toBe('focus true')
  })

  it('turns it on again after someone turned it off', async () => {
    const tab = hiddenTab()
    await dispatchHover(tab.session, 1, 1)
    await tab.raw.Emulation.setFocusEmulationEnabled({ enabled: false })
    forgetInputFocus(tab.session)
    expect(await within(dispatchScroll(tab.session, 5, 5, 0, 100), 500)).toBe(
      'done',
    )
  })

  it('still sends input on a session without the Emulation domain', async () => {
    const events: string[] = []
    const session = {
      Input: {
        dispatchMouseEvent: async (event: { type: string }) => {
          events.push(event.type)
        },
      },
    } as unknown as ProtocolApi
    await dispatchHover(session, 1, 1)
    expect(events).toEqual(['mouseMoved'])
  })
})

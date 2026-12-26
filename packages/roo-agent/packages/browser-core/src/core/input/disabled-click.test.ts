import { describe, expect, it } from 'bun:test'
import type { ProtocolApi } from '@roo/cdp-protocol/protocol-api'
import { clickOutcome } from './disabled-click'

/** A page with one control; `delivers` is whether a click on it reaches the page. */
function fakePage(control: { disabled: boolean; delivers: boolean }) {
  const listeners = new Set<() => void>()
  const view = {
    addEventListener: (_: string, listener: () => void) =>
      listeners.add(listener),
    removeEventListener: (_: string, listener: () => void) =>
      listeners.delete(listener),
  }
  const element = {
    nodeType: 1,
    ownerDocument: { defaultView: view },
    closest: () => (control.disabled ? {} : null),
  }
  const objects = new Map<string, unknown>([['el', element]])
  const session = {
    DOM: { resolveNode: async () => ({ object: { objectId: 'el' } }) },
    Runtime: {
      callFunctionOn: async (p: {
        functionDeclaration: string
        objectId: string
        returnByValue?: boolean
      }) => {
        const value = new Function(`return (${p.functionDeclaration})`)().call(
          objects.get(p.objectId),
        )
        if (p.returnByValue || !value) return { result: { value } }
        objects.set('kept', value)
        return { result: { objectId: 'kept' } }
      },
    },
  } as unknown as ProtocolApi
  let clicks = 0
  const click = async () => {
    clicks++
    if (control.delivers) for (const listener of listeners) listener()
  }
  return {
    run: () => clickOutcome(session, 7, click),
    clicks: () => clicks,
    listeners,
  }
}

describe('clickOutcome', () => {
  it('says when the browser dropped the click on a disabled control', async () => {
    const page = fakePage({ disabled: true, delivers: false })
    expect(await page.run()).toEqual({ reached: false })
    expect(page.clicks()).toBe(1)
    expect(page.listeners.size).toBe(0)
  })

  it('counts a click that an element around the control took', async () => {
    const page = fakePage({ disabled: true, delivers: true })
    expect(await page.run()).toEqual({ reached: true })
  })

  it('does not listen on a control that is enabled', async () => {
    const page = fakePage({ disabled: false, delivers: false })
    expect(await page.run()).toEqual({ reached: true })
  })
})

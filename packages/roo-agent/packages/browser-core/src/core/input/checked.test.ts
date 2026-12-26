import { describe, expect, it } from 'bun:test'
import type { ProtocolApi } from '@roo/cdp-protocol/protocol-api'
import type { Observer } from '../observer/observer'
import type { PageManager } from '../pages'
import { Input } from './input'

/** The few DOM members the page-side check reads. */
function element(attrs: Record<string, string>) {
  return {
    nodeType: 1,
    isConnected: true,
    localName: 'div',
    getAttribute: (name: string) => attrs[name] ?? null,
    querySelectorAll: () => [],
    attrs,
  }
}
type FakeElement = ReturnType<typeof element>

/** One custom control; `onClick` is what the page does with a click. */
function fakeControl(
  attrs: Record<string, string>,
  onClick: (el: FakeElement) => void,
) {
  const el = element({ ...attrs })
  const state = { clicks: 0, el }
  const session = {
    DOM: {
      scrollIntoViewIfNeeded: async () => ({}),
      getContentQuads: async () => ({ quads: [[0, 0, 9, 0, 9, 9, 0, 9]] }),
      getNodeForLocation: async () => ({ backendNodeId: 7 }),
      resolveNode: async () => ({ object: { objectId: 'c' } }),
    },
    Runtime: {
      callFunctionOn: async (p: { functionDeclaration: string }) => ({
        result: {
          value: new Function(`return (${p.functionDeclaration})`)().call(el),
        },
      }),
    },
    Input: {
      dispatchMouseEvent: async (e: { type: string }) => {
        if (e.type !== 'mouseReleased') return
        state.clicks++
        onClick(el)
      },
    },
  } as unknown as ProtocolApi
  const observer = {
    resolveRef: async () => ({ session, backendNodeId: 7 }),
  } as unknown as Observer
  const pages = {
    getSession: async () => ({ session }),
  } as unknown as PageManager
  return { state, input: new Input(observer, pages, 1) }
}

const flip = (el: FakeElement) => {
  el.attrs['aria-checked'] =
    el.attrs['aria-checked'] === 'true' ? 'false' : 'true'
}
const SWITCH_ON = { role: 'switch', 'aria-checked': 'true' }
const SWITCH_OFF = { role: 'switch', 'aria-checked': 'false' }

describe('check and uncheck on a custom switch', () => {
  it('check leaves a switch that is already on alone', async () => {
    const { state, input } = fakeControl(SWITCH_ON, flip)
    await input.check('e1')
    await input.checkBackendNode(7)
    expect(state.clicks).toBe(0)
    expect(state.el.attrs['aria-checked']).toBe('true')
  })

  it('uncheck turns it off, once', async () => {
    const { state, input } = fakeControl(SWITCH_ON, flip)
    await input.uncheck('e1')
    await input.uncheck('e1')
    expect(state.clicks).toBe(1)
    expect(state.el.attrs['aria-checked']).toBe('false')
  })

  it('waits for a switch that moves once the server answered', async () => {
    const { state, input } = fakeControl(SWITCH_OFF, (el) => {
      setTimeout(() => flip(el), 1_300)
    })
    expect(await input.check('e1')).toEqual({ clicked: true, checked: true })
    expect(state.el.attrs['aria-checked']).toBe('true')
  })
})

describe('a control that does not take the change', () => {
  // A saved playbook goes on after such a step, as it did before.
  it('is reported as it is, clicked once and without an error', async () => {
    const { state, input } = fakeControl(SWITCH_OFF, () => {})
    expect(await input.check('e1')).toEqual({ clicked: true, checked: false })
    expect(state.clicks).toBe(1)
  })

  it('uncheck leaves an element without a checked state alone', async () => {
    const { state, input } = fakeControl({}, () => {})
    expect(await input.uncheck('e1')).toEqual({ clicked: false, checked: null })
    expect(state.clicks).toBe(0)
  })
})

import { describe, expect, it } from 'bun:test'
import type { ProtocolApi } from '@roo/cdp-protocol/protocol-api'
import type { Observer } from '../observer/observer'
import type { PageManager } from '../pages'
import { Input } from './input'

/**
 * A rich-text editor (a contenteditable like a mail compose body) behind a fake
 * CDP session, with the macOS keyboard: Blink ignores Cmd+A unless the key
 * event carries the `selectAll` editing command, a click leaves the caret where
 * it lands (the middle of the text) and a triple-click selects one paragraph.
 */
function fakeEditor(initial: string, options: { insideEditor?: boolean } = {}) {
  const state = { text: initial, start: 0, end: 0, triples: 0 }
  const insert = (s: string) => {
    state.text =
      state.text.slice(0, state.start) + s + state.text.slice(state.end)
    state.start = state.end = state.start + s.length
  }
  const session = {
    DOM: {
      scrollIntoViewIfNeeded: async () => ({}),
      getContentQuads: async () => ({
        quads: [[0, 0, 100, 0, 100, 100, 0, 100]],
      }),
      resolveNode: async () => ({ object: { objectId: 'editor' } }),
      focus: async () => ({}),
    },
    Runtime: {
      callFunctionOn: async ({
        functionDeclaration: fn,
      }: {
        functionDeclaration: string
      }) => {
        if (fn.includes('textIn(f)!==textIn(this)')) {
          return { result: { value: options.insideEditor === true } }
        }
        if (fn.includes('selectNodeContents')) {
          state.start = 0
          state.end = state.text.length
          return { result: { value: 'contenteditable' } }
        }
        if (fn.includes("kind:'contenteditable'")) {
          return {
            result: {
              value: {
                kind: 'contenteditable',
                text: state.text,
                length: state.text.length,
                secret: false,
              },
            },
          }
        }
        // getInputValue: a div has no value, so its textContent.
        if (fn.includes('this.textContent'))
          return { result: { value: state.text } }
        return { result: {} }
      },
    },
    Input: {
      insertText: async (e: { text: string }) => insert(e.text),
      dispatchMouseEvent: async (e: { type: string; clickCount?: number }) => {
        if (e.type !== 'mousePressed') return
        const mid = Math.floor(state.text.length / 2)
        if (e.clickCount === 3) {
          state.triples++
          const from = state.text.lastIndexOf('\n', mid - 1) + 1
          const nl = state.text.indexOf('\n', mid)
          state.start = from
          state.end = nl === -1 ? state.text.length : nl
        } else {
          state.start = state.end = mid
        }
      },
      dispatchKeyEvent: async (e: {
        type: string
        key?: string
        text?: string
        commands?: string[]
      }) => {
        if (e.type === 'keyDown' && e.commands?.includes('selectAll')) {
          state.start = 0
          state.end = state.text.length
        } else if (e.type === 'keyDown' && e.key === 'Backspace') {
          if (state.start === state.end && state.start > 0) state.start--
          insert('')
        } else if (e.type === 'keyDown' && e.key === 'Tab') {
          throw new Error('Tab left the field')
        } else if (e.type !== 'keyUp' && e.text) {
          insert(e.text === '\r' ? '\n' : e.text)
        }
      },
    },
  } as unknown as ProtocolApi
  const observer = {
    lastRefs: new Map(),
    resolveRef: async () => ({ session, backendNodeId: 7 }),
  } as unknown as Observer
  const pages = {
    getSession: async () => ({ session }),
  } as unknown as PageManager
  return { state, input: new Input(observer, pages, 1) }
}

const OLD =
  'Hi there,\nFirst draft paragraph.\nSecond draft paragraph.\nThanks,\nMe'
const NEW = 'Hi there,\nRevised paragraph.\nThanks,\nMe'

describe('Input.fill on a contenteditable editor', () => {
  it('replaces the whole content instead of inserting at the click point', async () => {
    const { state, input } = fakeEditor(OLD)
    await input.fill('e1', NEW)
    expect(state.text).toBe(NEW)
    // A paragraph triple-click would nest the new text inside the old.
    expect(state.triples).toBe(0)
  })

  it('leaves one copy when the same fill is repeated (a retry)', async () => {
    const { state, input } = fakeEditor(OLD)
    await input.fill('e1', NEW)
    await input.fill('e1', NEW)
    await input.fill('e1', NEW)
    expect(state.text).toBe(NEW)
  })

  it('still types at the click point with clear:false', async () => {
    const { state, input } = fakeEditor('abcd')
    await input.fill('e1', 'X', { clear: false })
    expect(state.text).toBe('abXcd')
  })

  it('keeps a tab in the text instead of leaving the field', async () => {
    const { state, input } = fakeEditor(OLD)
    await input.fill('e1', 'name\tprice\nTea\t3')
    expect(state.text).toBe('name\tprice\nTea\t3')
  })

  it('stops typing once the call is stopped', async () => {
    const { state, input } = fakeEditor('')
    const controller = new AbortController()
    const session = (await (
      input as unknown as { pageSession(): Promise<ProtocolApi> }
    ).pageSession()) as unknown as {
      Input: { dispatchKeyEvent: (e: { text?: string }) => Promise<void> }
    }
    const dispatch = session.Input.dispatchKeyEvent
    let chars = 0
    session.Input.dispatchKeyEvent = async (e) => {
      await dispatch(e)
      if (e.text && ++chars === 3) controller.abort()
    }
    await expect(
      input.fill('e1', 'abcdefgh', { signal: controller.signal }),
    ).rejects.toThrow()
    expect(state.text).toBe('abc')
  })

  it('refuses to fill a paragraph inside a rich-text editor', async () => {
    const { state, input } = fakeEditor(OLD, { insideEditor: true })
    const answer = await input
      .fill('e1', 'Revised paragraph.')
      .then(String, String)
    expect(answer).toContain('rich-text editor')
    expect(state.text).toBe(OLD)
    expect(state.triples).toBe(0)
  })

  it('still types into a paragraph of an editor with clear:false', async () => {
    const { state, input } = fakeEditor('abcd', { insideEditor: true })
    await input.fill('e1', 'X', { clear: false })
    expect(state.text).toBe('abXcd')
  })

  it('refuses to type when the editor could not be cleared', async () => {
    const { state, input } = fakeEditor(OLD)
    const session = (await (
      input as unknown as { pageSession(): Promise<ProtocolApi> }
    ).pageSession()) as unknown as {
      Runtime: {
        callFunctionOn: (a: { functionDeclaration: string }) => Promise<unknown>
      }
      Input: { dispatchKeyEvent: (e: { commands?: string[] }) => Promise<void> }
    }
    // An editor that ignores every select-all and keeps its text.
    const call = session.Runtime.callFunctionOn
    session.Runtime.callFunctionOn = async (a) =>
      a.functionDeclaration.includes('selectNodeContents')
        ? { result: { value: 'contenteditable' } }
        : call(a)
    const key = session.Input.dispatchKeyEvent
    session.Input.dispatchKeyEvent = async (e) => key({ ...e, commands: [] })
    await expect(input.fill('e1', NEW)).rejects.toThrow('could not clear')
    expect(state.text.includes(NEW)).toBe(false)
  })
})

describe('Input.scroll without an element', () => {
  // A 1000x600 page on a screen at 200%: layoutViewport is in screen pixels,
  // mouse events are in page pixels.
  function scaledPage() {
    const wheels: Array<{ x: number; y: number }> = []
    const session = {
      Page: {
        getLayoutMetrics: async () => ({
          layoutViewport: { clientWidth: 2000, clientHeight: 1200 },
          cssLayoutViewport: { clientWidth: 1000, clientHeight: 600 },
        }),
      },
      Runtime: { evaluate: async () => ({ result: {} }) },
      Input: {
        dispatchMouseEvent: async (e: { type: string; x: number; y: number }) =>
          e.type === 'mouseWheel' && wheels.push({ x: e.x, y: e.y }),
      },
    } as unknown as ProtocolApi
    const pages = {
      getSession: async () => ({ session }),
    } as unknown as PageManager
    return { wheels, input: new Input({} as Observer, pages, 1) }
  }

  it('turns the wheel over the middle of the page on a scaled screen', async () => {
    const { wheels, input } = scaledPage()
    await input.scroll('down', 3)
    await input.scrollLegacy('down', 3)
    expect(wheels).toEqual([
      { x: 500, y: 300 },
      { x: 500, y: 300 },
    ])
  })
})

describe('a middle click', () => {
  async function clickWith(button: 'left' | 'middle') {
    let noted = 0
    const pressed: string[] = []
    const session = {
      DOM: {
        scrollIntoViewIfNeeded: async () => ({}),
        getContentQuads: async () => ({
          quads: [[0, 0, 10, 0, 10, 10, 0, 10]],
        }),
      },
      Page: {
        getLayoutMetrics: async () => ({
          cssLayoutViewport: { clientWidth: 100, clientHeight: 100 },
        }),
      },
      Input: {
        dispatchMouseEvent: async (e: { type: string; button?: string }) => {
          if (e.type === 'mousePressed') pressed.push(e.button ?? '')
        },
      },
    } as unknown as ProtocolApi
    const observer = {
      lastRefs: new Map(),
      resolveRef: async () => ({ session, backendNodeId: 7 }),
    } as unknown as Observer
    const pages = {
      getSession: async () => ({ session }),
    } as unknown as PageManager
    const input = new Input(observer, pages, 1, () => noted++)
    await input.click('e1', { button })
    return { noted, pressed }
  }

  it('is noted so its new tab can be paired with this page', async () => {
    expect(await clickWith('middle')).toEqual({ noted: 1, pressed: ['middle'] })
    expect(await clickWith('left')).toEqual({ noted: 0, pressed: ['left'] })
  })
})

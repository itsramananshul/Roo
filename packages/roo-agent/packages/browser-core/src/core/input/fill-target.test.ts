import { describe, expect, it } from 'bun:test'
import type { ProtocolApi } from '@roo/cdp-protocol/protocol-api'
import type { Observer } from '../observer/observer'
import type { PageManager } from '../pages'
import { Input } from './input'

interface FakePage {
  /** Something lies over the field. */
  cover?: string
  /** What has focus when the page gives it to nothing or keeps it elsewhere. */
  keepsFocus?: 'body' | 'modal'
  /** What the page does when the field is clicked or gets the keyboard. */
  onUse?: (
    el: Record<string, unknown>,
    next?: Record<string, unknown> | null,
  ) => void
  /** What the page does with every key. */
  onKey?: (el: Record<string, unknown>) => void
  /** The page takes the field out when used and focuses this instead (node 9). */
  swapsFor?: Record<string, unknown> | null
}

/** A text field (or `field.localName`) behind a fake CDP session. */
function fakeField(field: Record<string, unknown> = {}, page: FakePage = {}) {
  const log: { clicks: number; typed: string; set?: string } = {
    clicks: 0,
    typed: '',
  }
  const root = { activeElement: null as unknown }
  const el: Record<string, unknown> = {
    localName: 'input',
    readOnly: false,
    matches: () => false,
    contains: () => false,
    getRootNode: () => root,
    focus: () => focus(),
    dispatchEvent: () => true,
    ...field,
  }
  class HTMLInputElement {
    set value(value: string) {
      log.set = value
    }
  }
  Object.assign(root, {
    createElement: () => ({ value: '' }),
    defaultView: { HTMLInputElement, Event: class {} },
  })
  // <body> contains every field; a modal does not.
  const body = { contains: () => true }
  Object.assign(root, { body })
  Object.assign(el, { ownerDocument: root, isConnected: true })
  const next = page.swapsFor && { ...el, ...page.swapsFor }
  const modal = { contains: () => false }
  root.activeElement = page.keepsFocus === 'modal' ? modal : body
  const focus = () => {
    if (page.swapsFor !== undefined) {
      el.isConnected = false
      root.activeElement = next ?? body
    } else if (!page.keepsFocus) root.activeElement = el
    page.onUse?.(el, next)
  }
  const session = {
    Page: {
      getLayoutMetrics: async () => ({
        cssLayoutViewport: { pageX: 0, pageY: 0 },
      }),
    },
    DOM: {
      scrollIntoViewIfNeeded: async () => ({}),
      getContentQuads: async () => ({ quads: [[0, 0, 9, 0, 9, 9, 0, 9]] }),
      getNodeForLocation: async () => ({ backendNodeId: page.cover ? 8 : 7 }),
      resolveNode: async (p: { backendNodeId: number }) => ({
        object: { objectId: String(p.backendNodeId) },
      }),
      describeNode: async () => ({ node: { backendNodeId: 9 } }),
      focus: async () => focus(),
    },
    Runtime: {
      callFunctionOn: async ({
        functionDeclaration: fn,
        objectId,
        returnByValue,
        arguments: args = [],
      }: {
        functionDeclaration: string
        objectId: string
        returnByValue?: boolean
        arguments?: { value: unknown }[]
      }) => {
        if (fn.startsWith('function (hit)')) {
          return { result: { value: page.cover ?? null } }
        }
        // Clearing and reading the text is not what these tests are about.
        if (fn.includes('fieldOf') || fn.includes('textContent')) {
          return { result: { value: null } }
        }
        const value = new Function(`return (${fn})`)().call(
          objectId === '9' ? next : el,
          ...args.map((each) => each.value),
        )
        if (returnByValue) return { result: { value } }
        return { result: { ...(value && { objectId: '9' }) } }
      },
    },
    Input: {
      dispatchMouseEvent: async (e: { type: string }) => {
        if (e.type !== 'mousePressed') return
        log.clicks++
        if (page.cover) page.onUse?.(el)
        else focus()
      },
      dispatchKeyEvent: async (e: { text?: string }) => {
        log.typed += e.text ?? ''
        page.onKey?.(el)
      },
    },
  } as unknown as ProtocolApi
  const entry = { backendNodeId: 7 }
  const observer = {
    lastRefs: new Map([['e1', entry]]),
    resolveRef: async () => ({ session, backendNodeId: 7 }),
  } as unknown as Observer
  const pages = {
    getSession: async () => ({ session }),
  } as unknown as PageManager
  return { log, entry, input: new Input(observer, pages, 1) }
}

describe('fill on a covered field', () => {
  it('focuses the field instead of clicking what covers it', async () => {
    const { log, input } = fakeField({}, { cover: '<a#banner>' })
    await input.fill('e1', 'hello')
    expect(log).toEqual({ clicks: 0, typed: 'hello' })
  })

  it('names the cover and types nothing when the page keeps the focus', async () => {
    for (const keepsFocus of ['body', 'modal'] as const) {
      const { log, input } = fakeField({}, { cover: '<div#modal>', keepsFocus })
      await expect(input.fill('e1', 'hello')).rejects.toThrow('<div#modal>')
      expect(log).toEqual({ clicks: 0, typed: '' })
    }
  })

  it('still clicks a field nothing covers', async () => {
    const { log, input } = fakeField()
    await input.fill('e1', 'hello')
    expect(log).toEqual({ clicks: 1, typed: 'hello' })
  })

  it('clicks the cover of an element that only stands in for an editor', async () => {
    for (const field of [{ localName: 'div' }, { matches: () => true }]) {
      const { log, input } = fakeField(field, {
        cover: '<div.click-to-edit>',
        onUse: (it) => {
          it.matches = () => false
        },
      })
      await input.fill('e1', 'hello')
      expect(log).toEqual({ clicks: 1, typed: 'hello' })
    }
  })
})

describe('fill on a field that takes no text', () => {
  it('refuses a disabled or read-only field without typing', async () => {
    const disabled = fakeField({ matches: () => true })
    await expect(disabled.input.fill('e1', 'x')).rejects.toThrow('disabled')
    const readOnly = fakeField({ readOnly: true })
    await expect(readOnly.input.fill('e1', 'x')).rejects.toThrow('read-only')
    expect([disabled.log.typed, readOnly.log.typed]).toEqual(['', ''])
  })

  it('fills a field whose read-only is lifted once it has focus', async () => {
    for (const delay of [0, 120]) {
      const { log, input } = fakeField(
        { readOnly: true },
        {
          onUse: (el) => {
            setTimeout(() => {
              el.readOnly = false
            }, delay)
          },
        },
      )
      await input.fill('e1', 'hello')
      expect(log.typed).toBe('hello')
    }
  })

  it('fills the field the page put in its place when it was clicked', async () => {
    for (const old of [{ readOnly: true }, { matches: () => true }, {}]) {
      const { log, entry, input } = fakeField(old, {
        swapsFor: { readOnly: false, matches: () => false },
      })
      await input.fill('e1', 'hello')
      expect(log.typed).toBe('hello')
      // The answer quotes what that field holds, not the one that is gone.
      expect(entry.backendNodeId).toBe(9)
    }
  })

  it('types nothing when the new field takes no text or has no focus', async () => {
    const locked = fakeField({}, { swapsFor: { readOnly: true } })
    await expect(locked.input.fill('e1', 'x')).rejects.toThrow('read-only')
    const nowhere = fakeField({ readOnly: true }, { swapsFor: null })
    await expect(nowhere.input.fill('e1', 'x')).rejects.toThrow(
      'took this field away',
    )
    expect([locked.log.typed, nowhere.log.typed]).toEqual(['', ''])
  })

  it('sends no key to a control that has the focus instead of the field', async () => {
    const refused = async (
      { log, input }: ReturnType<typeof fakeField>,
      how: 'byRef' | 'replayed' = 'byRef',
    ) => {
      const value = '2026-03-05'
      const fill =
        how === 'byRef'
          ? input.fill('e1', value)
          : input.fillBackendNode(7, value)
      // Not expect().rejects: it would wait for them one after the other.
      const answer = await fill.then(String, String)
      expect(answer).toContain('took this field away')
      expect([log.typed, log.set]).toEqual(['', undefined])
    }
    const controls = [
      { localName: 'button' },
      { localName: 'a' },
      { localName: 'select' },
      { localName: 'iframe' },
      { type: 'button' },
      { type: 'checkbox' },
    ]
    await Promise.all(
      controls.flatMap((swapsFor) => [
        refused(fakeField({}, { swapsFor })),
        refused(fakeField({}, { swapsFor }), 'replayed'),
        refused(fakeField({ type: 'date' }, { swapsFor })),
      ]),
    )
  })

  it('waits for a field that gets the focus after a button had it', async () => {
    const { log, input } = fakeField(
      {},
      {
        swapsFor: { localName: 'button' },
        onUse: (_, next) => {
          setTimeout(() => {
            if (next) next.localName = 'input'
          }, 120)
        },
      },
    )
    await input.fill('e1', 'hello')
    expect(log.typed).toBe('hello')
  })
})

describe('fill on a text field that is a date once it has the keyboard', () => {
  const becomesDate = {
    onUse: (el: Record<string, unknown>) => {
      el.type = 'date'
    },
  }

  it('sets the date instead of typing it', async () => {
    for (const page of [becomesDate, { swapsFor: { type: 'date' } }]) {
      const { log, input } = fakeField({ type: 'text' }, page)
      await input.fill('e1', '2026-03-04')
      expect(log).toEqual({ clicks: 1, typed: '', set: '2026-03-04' })
    }
  })

  it('sets the date when the field changes only while the text is typed', async () => {
    const page = { onKey: becomesDate.onUse }
    const { log, input } = fakeField({ type: 'text' }, page)
    await input.fill('e1', '2026-03-04')
    expect(log.set).toBe('2026-03-04')
  })

  it('is done when the page took the field out after the text', async () => {
    const page = {
      onKey: (el: Record<string, unknown>) => {
        el.type = 'date'
        el.isConnected = false
      },
    }
    const { log, input } = fakeField({ type: 'text' }, page)
    await input.fill('e1', 'hello')
    expect(log).toEqual({ clicks: 1, typed: 'hello' })
  })
})

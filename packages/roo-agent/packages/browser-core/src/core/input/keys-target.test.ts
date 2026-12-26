import { describe, expect, it } from 'bun:test'
import type { ProtocolApi } from '@roo/cdp-protocol/protocol-api'
import { takeKeys } from './keys-target'

interface FakeElement {
  name: string
  localName?: string
  attrs?: Record<string, string>
  children?: FakeElement[]
  /** What focus() does; without it the element cannot take the keyboard. */
  onFocus?: (page: { active: string }) => void
  value?: string
}

/** A page of nested elements; the name of the focused one is `active`. */
function fakePage(tree: FakeElement[], start: string) {
  const state = { active: start }
  const nodes = new Map<string, Record<string, unknown>>()
  const body = { contains: () => true }
  const doc = { body, documentElement: {}, hasFocus: () => true }
  const root = {
    get activeElement() {
      return nodes.get(state.active) ?? body
    },
    getElementById: (id: string) => nodes.get(id) ?? null,
  }
  const inside = (spec: FakeElement): string[] => [
    spec.name,
    ...(spec.children ?? []).flatMap(inside),
  ]
  const add = (spec: FakeElement) => {
    const localName = spec.localName ?? 'div'
    const caret = { end: 0 }
    const listeners = new Set<() => void>()
    const names = new Set(inside(spec))
    nodes.set(spec.name, {
      name: spec.name,
      localName,
      ownerDocument: doc,
      getRootNode: () => root,
      getAttribute: (name: string) => spec.attrs?.[name] ?? null,
      hasAttribute: (name: string) => name in (spec.attrs ?? {}),
      matches: (selector: string) =>
        selector.split(',').some((each) => each === localName),
      contains: (other: { name?: string }) => names.has(other?.name ?? ''),
      addEventListener: (_: string, listener: () => void) =>
        listeners.add(listener),
      removeEventListener: (_: string, listener: () => void) =>
        listeners.delete(listener),
      focus: () => {
        if (!spec.onFocus) return
        for (const listener of listeners) listener()
        spec.onFocus(state)
      },
      value: spec.value,
      get selectionEnd() {
        return caret.end
      },
      setSelectionRange: (_: number, end: number) => {
        caret.end = end
      },
    })
    for (const child of spec.children ?? []) add(child)
  }
  for (const spec of tree) add(spec)
  let target = ''
  const session = {
    DOM: { resolveNode: async () => ({ object: { objectId: 'x' } }) },
    Runtime: {
      callFunctionOn: async (p: { functionDeclaration: string }) => ({
        result: {
          value: new Function(`return (${p.functionDeclaration})`)().call(
            nodes.get(target),
          ),
        },
      }),
    },
  } as unknown as ProtocolApi
  return {
    state,
    caretOf: (name: string) => nodes.get(name)?.selectionEnd,
    aim: (name: string) => {
      target = name
      return takeKeys(session, 1)
    },
  }
}

const takes = (name: string) => (page: { active: string }) => {
  page.active = name
}
const FIELD = { localName: 'input', name: 'field', onFocus: takes('field') }
const OTHER = { localName: 'input', name: 'other', onFocus: takes('other') }

describe('takeKeys', () => {
  it('moves the keyboard to the field, behind the text it holds', async () => {
    const page = fakePage([{ ...FIELD, value: 'abc' }, OTHER], 'other')
    expect(await page.aim('field')).toBe('element')
    expect(page.state.active).toBe('field')
    expect(page.caretOf('field')).toBe(3)
  })

  it('leaves a field that has the keyboard, and its caret, alone', async () => {
    const page = fakePage([{ ...FIELD, value: 'abc' }], 'field')
    expect(await page.aim('field')).toBe('element')
    expect(page.caretOf('field')).toBe(0)
  })

  it('does not take a page where nothing has focus for the field', async () => {
    const page = fakePage([FIELD], 'body')
    expect(await page.aim('field')).toBe('element')
    expect(page.state.active).toBe('field')
  })

  it('leaves the keyboard with the list, grid or combobox around an item', async () => {
    const option = {
      name: 'item',
      attrs: { role: 'option' },
      onFocus: takes('item'),
    }
    const row = { name: 'item', attrs: { role: 'row' } }
    const input = { name: 'widget', localName: 'input' }
    for (const tree of [
      [{ name: 'widget', attrs: { role: 'listbox' }, children: [option] }],
      [{ name: 'widget', attrs: { role: 'grid' }, children: [row] }],
      [
        { ...input, attrs: { role: 'combobox', 'aria-controls': 'popup' } },
        { name: 'popup', children: [option] },
      ],
      // Many suggestion lists are not linked to their field at all.
      [input, option],
    ]) {
      const page = fakePage(tree, 'widget')
      expect(await page.aim('item')).toBe('widget')
      expect(page.state.active).toBe('widget')
    }
  })

  it('gives a button or field inside a focused grid its own keyboard', async () => {
    const page = fakePage(
      [{ name: 'grid', attrs: { role: 'grid' }, children: [FIELD] }],
      'grid',
    )
    expect(await page.aim('field')).toBe('element')
    expect(page.state.active).toBe('field')
  })

  it('follows the page when it passes the keyboard on', async () => {
    const opener = { ...FIELD, localName: 'button', onFocus: takes('other') }
    const page = fakePage([opener, OTHER], 'body')
    expect(await page.aim('field')).toBe('element')
    expect(page.state.active).toBe('other')
  })

  it('refuses when a dialog takes the keyboard back', async () => {
    const page = fakePage([{ ...FIELD, onFocus: () => {} }, OTHER], 'other')
    await expect(page.aim('field')).rejects.toThrow('nothing was sent')
  })

  it('says when the element cannot take the keyboard', async () => {
    const page = fakePage([{ name: 'text' }, OTHER], 'other')
    expect(await page.aim('text')).toBe('active')
    expect(page.state.active).toBe('other')
  })
})

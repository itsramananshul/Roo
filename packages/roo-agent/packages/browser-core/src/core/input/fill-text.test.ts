import { describe, expect, it } from 'bun:test'
import type { ProtocolApi } from '@roo/cdp-protocol/protocol-api'
import type { Observer } from '../observer/observer'
import type { PageManager } from '../pages'
import { Input } from './input'

/**
 * One field that has the focus, behind a fake CDP session. `keydown` stands for
 * the page's own key handler: it sees every key press before the field does and
 * cancels it by returning false.
 */
function fakeField(
  kind: 'input' | 'textarea' | 'contenteditable',
  keydown: (key: string, shift: boolean, field: { text: string }) => unknown,
  { codeEditor = false } = {},
) {
  const field = { text: '' }
  const session = {
    DOM: {
      scrollIntoViewIfNeeded: async () => ({}),
      getContentQuads: async () => ({
        quads: [[0, 0, 100, 0, 100, 20, 0, 20]],
      }),
      resolveNode: async () => ({ object: { objectId: 'field' } }),
    },
    Runtime: {
      callFunctionOn: async ({
        functionDeclaration: fn,
      }: {
        functionDeclaration: string
      }) => {
        if (fn.includes('selectNodeContents'))
          return { result: { value: kind } }
        if (fn.includes("kind:'contenteditable'")) {
          const { text } = field
          return {
            result: {
              value: { kind, text, length: text.length, secret: false },
            },
          }
        }
        if (fn.includes('.cm-editor')) return { result: { value: codeEditor } }
        if (fn.includes('badInput'))
          return { result: { value: kind === 'input' && field.text === '' } }
        if (fn.includes('this.textContent'))
          return { result: { value: field.text } }
        return { result: {} }
      },
    },
    Input: {
      dispatchMouseEvent: async () => ({}),
      insertText: async ({ text }: { text: string }) => {
        field.text += text
      },
      dispatchKeyEvent: async (e: {
        type: string
        key: string
        text?: string
        modifiers?: number
      }) => {
        if (e.type === 'keyDown') {
          const goesOn = keydown(e.key, e.modifiers === 8, field) !== false
          if (!goesOn) return
          if (e.key === 'Backspace') field.text = ''
        }
        if (e.type !== 'keyUp' && e.text) {
          const isBreak = e.text === '\r'
          if (!isBreak || kind !== 'input')
            field.text += isBreak ? '\n' : e.text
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
  return { field, input: new Input(observer, pages, 1) }
}

describe('Input.fill with line breaks in a one-line field', () => {
  function formField() {
    const submitted: string[] = []
    const fake = fakeField('input', (key, _shift, field) => {
      if (key === 'Enter') submitted.push(field.text)
    })
    return { ...fake, submitted }
  }

  it('does not submit the form for a break at the end', async () => {
    const { field, input, submitted } = formField()
    await input.fill('e1', 'ann@x.com\r\n')
    expect(submitted).toEqual([])
    expect(field.text).toBe('ann@x.com')
  })

  it('puts a space where the value breaks', async () => {
    const { field, input, submitted } = formField()
    await input.fill('e1', '12 Main St\nSpringfield')
    expect(submitted).toEqual([])
    expect(field.text).toBe('12 Main St Springfield')
  })
})

describe('Input.fill with line breaks in a box where Enter means Send', () => {
  const DRAFT = 'Hi Ann,\nthe offer is 500.\r\nBob'

  for (const kind of ['textarea', 'contenteditable'] as const) {
    it(`keeps the draft in one piece in a ${kind}`, async () => {
      const sent: string[] = []
      const { field, input } = fakeField(kind, (key, shift, box) => {
        if (key !== 'Enter' || shift) return true
        sent.push(box.text)
        box.text = ''
        return false
      })
      await input.fill('e1', DRAFT)
      expect(sent).toEqual([])
      expect(field.text).toBe('Hi Ann,\nthe offer is 500.\nBob')
    })
  }

  it('does not pick a suggestion that is open at the end of a line', async () => {
    const { field, input } = fakeField('textarea', (key, _shift, box) => {
      if (key !== 'Enter' || !box.text.endsWith('@bob')) return true
      box.text = box.text.replace('@bob', '@BobbyTables ')
      return false
    })
    await input.fill('e1', 'hi @bob\nthanks')
    expect(field.text).toBe('hi @bob\nthanks')
  })
})

describe('Input.fill and Backspace in an empty input', () => {
  function recipients() {
    const chosen = ['alice', 'bob']
    const fake = fakeField('input', (key, _shift, field) => {
      if (key === 'Backspace' && field.text === '') chosen.pop()
    })
    return { ...fake, chosen }
  }

  it('leaves the entries already chosen alone', async () => {
    const { field, input, chosen } = recipients()
    await input.fill('e1', 'carol')
    expect(field.text).toBe('carol')
    expect(chosen).toEqual(['alice', 'bob'])
  })

  it('still replaces text that is there', async () => {
    const { field, input, chosen } = recipients()
    field.text = 'old'
    await input.fill('e1', 'carol')
    expect(field.text).toBe('carol')
    expect(chosen).toEqual(['alice', 'bob'])
  })
})

describe('Input.fill with tabs', () => {
  const TABLE = 'name\tprice\nTea\t3'
  const fields = [
    { kind: 'input', holds: 'name\tprice Tea\t3' },
    { kind: 'textarea', holds: TABLE },
    { kind: 'contenteditable', holds: TABLE },
    { kind: 'contenteditable', codeEditor: true, holds: TABLE },
  ] as const

  for (const { kind, holds, ...options } of fields) {
    const name = 'codeEditor' in options ? 'code editor' : kind
    it(`keeps tabs and line breaks in a ${name}, never pressing Tab`, async () => {
      const pressed: string[] = []
      const { field, input } = fakeField(
        kind,
        (key) => pressed.push(key),
        options,
      )
      await input.fill('e1', TABLE)
      expect(pressed).not.toContain('Tab')
      expect(pressed).not.toContain('\t')
      expect(field.text).toBe(holds)
    })
  }

  it('keeps a tab in a value without line breaks', async () => {
    const pressed: string[] = []
    const { field, input } = fakeField('input', (key) => pressed.push(key))
    await input.fill('e1', 'Tea\t3')
    expect(pressed).toEqual(['T', 'e', 'a', '3'])
    expect(field.text).toBe('Tea\t3')
  })
})

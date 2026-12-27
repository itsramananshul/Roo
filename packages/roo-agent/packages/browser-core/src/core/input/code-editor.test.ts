import { describe, expect, it } from 'bun:test'
import type { ProtocolApi } from '@roo/cdp-protocol/protocol-api'
import { actingFor, currentActor } from '../actor'
import type { Observer } from '../observer/observer'
import type { PageManager } from '../pages'
import { Input } from './input'
import { typeText } from './keyboard'

class FakeDataTransfer {
  text = ''
  setData(_type: string, text: string) {
    this.text = text
  }
}
class FakePaste {
  text: string
  constructor(_type: string, init: { clipboardData: FakeDataTransfer }) {
    this.text = init.clipboardData.text
  }
}

/**
 * The focused text area of an editor that indents each new line like the one
 * before plus two spaces, as code editors do. `paste` says what the page does
 * with a paste: the editor takes it, or the page cancels it.
 */
function focusedEditor(opts: { selector: string; paste?: 'blocked' }) {
  const state = { text: '', pastes: 0, byAgent: false }
  const editor = {
    get textContent() {
      return state.text
    },
  }
  const element = {
    matches: (list: string) => list.split(',').includes(opts.selector),
    closest: () => editor,
    ownerDocument: {
      defaultView: {
        DataTransfer: FakeDataTransfer,
        ClipboardEvent: FakePaste,
        document: { hidden: false },
      },
    },
    dispatchEvent: (paste: FakePaste) => {
      state.pastes++
      state.byAgent = currentActor()?.acting === true
      if (opts.paste !== 'blocked') state.text += paste.text
      return false
    },
  }
  const session = {
    Runtime: {
      evaluate: async () => ({ result: { objectId: 'focused' } }),
      callFunctionOn: async (a: {
        functionDeclaration: string
        arguments: Array<{ value: string }>
      }) => ({
        result: {
          value: await new Function(`return (${a.functionDeclaration})`)().call(
            element,
            ...a.arguments.map((arg) => arg.value),
          ),
        },
      }),
    },
    Input: {
      dispatchKeyEvent: async (e: { type: string; text?: string }) => {
        if (e.type === 'keyUp' || !e.text) return
        const line = state.text.slice(state.text.lastIndexOf('\n') + 1)
        state.text += e.text === '\r' ? `\n${line.match(/^ */)?.[0]}  ` : e.text
      },
    },
  } as unknown as ProtocolApi
  return { state, session }
}

const CODE = 'function f() {\n  const a = 1\n  return a\n}'

describe('typeText in a code editor', () => {
  for (const selector of [
    '.monaco-editor .native-edit-context',
    '.cm-editor .cm-content',
    '.CodeMirror textarea',
  ]) {
    it(`keeps the indentation of several lines (${selector})`, async () => {
      const { state, session } = focusedEditor({ selector })
      await typeText(session, CODE.replaceAll('\n', '\r\n'))
      expect(state.text).toBe(CODE)
    })
  }

  it('pastes a list into a rich-text editor in one piece', async () => {
    const { state, session } = focusedEditor({
      selector: '[contenteditable="true"]',
    })
    const LIST = 'Plan:\n1. Buy milk\n- Call Sam\nThanks,\nAnna'
    await typeText(session, LIST)
    expect(state.pastes).toBe(1)
    expect(state.text).toBe(LIST)
  })

  it('counts as something the agent does in the page', async () => {
    const { state, session } = focusedEditor({
      selector: '.cm-editor .cm-content',
    })
    await actingFor({ id: 'agent', acting: false }, () =>
      typeText(session, CODE),
    )
    expect(state).toMatchObject({ pastes: 1, byAgent: true })
  })

  it('types when the page blocks pasting', async () => {
    const { state, session } = focusedEditor({
      selector: '.cm-editor .cm-content',
      paste: 'blocked',
    })
    await typeText(session, 'a\nb')
    expect(state.text).toBe('a\n  b')
  })

  it('presses Enter for a new line at the end', async () => {
    const { state, session } = focusedEditor({
      selector: '.cm-editor .cm-content',
    })
    await typeText(session, 'select 1\n')
    expect(state.pastes).toBe(0)
  })

  it('pastes into no other field', async () => {
    const { state, session } = focusedEditor({ selector: 'textarea.notes' })
    await typeText(session, 'a\nb')
    expect(state.pastes).toBe(0)
  })
})

describe('Input.fill in a code editor', () => {
  /** The editor's text area as the field that `ref` names, read as a textarea. */
  function filled(opts: Parameters<typeof focusedEditor>[0]) {
    const { state, session } = focusedEditor(opts)
    const paste = session.Runtime.callFunctionOn
    Object.assign(session, {
      DOM: {
        scrollIntoViewIfNeeded: async () => ({}),
        getContentQuads: async () => ({
          quads: [[0, 0, 100, 0, 100, 20, 0, 20]],
        }),
        resolveNode: async () => ({ object: { objectId: 'field' } }),
      },
    })
    Object.assign(session.Input, {
      dispatchMouseEvent: async () => ({}),
      insertText: async ({ text }: { text: string }) => {
        state.text += text
      },
    })
    session.Runtime.callFunctionOn = (async (
      a: Parameters<typeof paste>[0],
    ) => {
      const fn = a.functionDeclaration
      if (fn.includes('ClipboardEvent')) return paste(a)
      if (fn.includes("kind:'contenteditable'"))
        return {
          result: {
            value: { kind: 'textarea', text: '', length: 0, secret: false },
          },
        }
      return { result: {} }
    }) as typeof paste
    const observer = {
      lastRefs: new Map(),
      resolveRef: async () => ({ session, backendNodeId: 7 }),
    } as unknown as Observer
    const pages = {
      getSession: async () => ({ session }),
    } as unknown as PageManager
    return { state, input: new Input(observer, pages, 1) }
  }

  for (const selector of [
    '.monaco-editor .inputarea',
    '.CodeMirror textarea',
  ]) {
    it(`keeps the indentation of several lines (${selector})`, async () => {
      const { state, input } = filled({ selector })
      await input.fill('e1', CODE.replaceAll('\n', '\r\n'))
      expect(state.pastes).toBe(1)
      expect(state.text).toBe(CODE)
    })
  }

  it('tries a blocked paste only once', async () => {
    const { state, input } = filled({
      selector: '.CodeMirror textarea',
      paste: 'blocked',
    })
    await input.fill('e1', 'a\nb')
    expect(state.pastes).toBe(1)
    expect(state.text).toBe('a\nb')
  })

  it('does not wait long for a blocked single-line paste', async () => {
    const { state, input } = filled({
      selector: '.CodeMirror textarea',
      paste: 'blocked',
    })
    const started = performance.now()
    await input.fill('e1', 'hello')
    expect(performance.now() - started).toBeLessThan(600)
    expect(state.pastes).toBe(1)
    expect(state.text).toBe('hello')
  })
})

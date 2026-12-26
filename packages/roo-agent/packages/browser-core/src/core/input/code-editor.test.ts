import { describe, expect, it } from 'bun:test'
import type { ProtocolApi } from '@roo/cdp-protocol/protocol-api'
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
  const state = { text: '', pastes: 0 }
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

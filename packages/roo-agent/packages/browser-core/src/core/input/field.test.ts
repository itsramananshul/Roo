import { describe, expect, it } from 'bun:test'
import type { ProtocolApi } from '@roo/cdp-protocol/protocol-api'
import { parseHTML } from 'linkedom'
import { readFieldText } from './field'

/** Reads the editor in `html` with the function the page would run. */
async function readEditor(html: string) {
  const { document } = parseHTML(`<main>${html}</main>`)
  const editor = document.querySelector('[role=textbox]') as HTMLElement
  Object.defineProperty(editor, 'isContentEditable', { value: true })
  Object.defineProperty(editor, 'innerText', { value: editor.textContent })
  const session = {
    DOM: { resolveNode: async () => ({ object: { objectId: 'editor' } }) },
    Runtime: {
      callFunctionOn: async (a: { functionDeclaration: string }) => ({
        result: {
          value: new Function(`return (${a.functionDeclaration})`)().call(
            editor,
          ),
        },
      }),
    },
  } as unknown as ProtocolApi
  return (await readFieldText(session, 1))?.text
}

describe('readFieldText in an editor that shows a placeholder', () => {
  it('reads an empty Slate editor as empty', async () => {
    expect(
      await readEditor(
        '<div role="textbox"><p><span data-slate-placeholder="true" contenteditable="false">Write a message</span><span data-slate-zero-width="n">\uFEFF</span></p></div>',
      ),
    ).toBe('')
  })

  it('reads an empty CodeMirror editor as empty', async () => {
    expect(
      await readEditor(
        '<div role="textbox" class="cm-content"><div class="cm-line"><span class="cm-placeholder" contenteditable="false">Write some code</span></div></div>',
      ),
    ).toBe('')
  })

  it('still reads text that is no placeholder', async () => {
    expect(
      await readEditor(
        '<div role="textbox"><p>Hi <span contenteditable="false">@Ann</span></p></div>',
      ),
    ).toBe('Hi @Ann')
  })
})

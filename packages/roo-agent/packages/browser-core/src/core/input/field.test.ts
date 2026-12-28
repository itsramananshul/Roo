import { describe, expect, it } from 'bun:test'
import type { ProtocolApi } from '@roo/cdp-protocol/protocol-api'
import { parseHTML } from 'linkedom'
import { isPartOfRichTextEditor, readFieldText } from './field'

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

async function readNode(
  html: string,
  selector: string,
  setup: (
    el: HTMLElement,
    document: Document,
    window: Record<string, unknown>,
  ) => void,
) {
  const parsed = parseHTML(`<main>${html}</main>`)
  const node = parsed.document.querySelector(selector) as HTMLElement
  setup(
    node,
    parsed.document as unknown as Document,
    parsed.window as unknown as Record<string, unknown>,
  )
  const session = {
    DOM: { resolveNode: async () => ({ object: { objectId: 'editor' } }) },
    Runtime: {
      callFunctionOn: async (a: { functionDeclaration: string }) => ({
        result: {
          value: new Function(`return (${a.functionDeclaration})`)().call(node),
        },
      }),
    },
  } as unknown as ProtocolApi
  return readFieldText(session, 1)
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

describe('readFieldText in a code editor', () => {
  const LONG = Array.from({ length: 200 }, (_, i) => `line ${i + 1}`).join('\n')

  it('reads an ordinary input inside an editor container as its own value', async () => {
    const cm5 = await readNode(
      '<div class="CodeMirror"><input class="search-field" role="textbox"><textarea></textarea></div>',
      '.search-field',
      (el) => {
        Object.defineProperty(el, 'value', { value: 'find me' })
        const wrapper = el.parentElement
        if (wrapper)
          Object.assign(wrapper, {
            CodeMirror: { getValue: () => LONG },
          })
      },
    )
    expect(cm5?.text).toBe('find me')

    const monaco = await readNode(
      '<div class="monaco-editor"><div class="find-widget"><input class="find-input" role="textbox"></div><textarea class="inputarea"></textarea></div>',
      '.find-input',
      (el, document, window) => {
        Object.defineProperty(el, 'value', { value: 'find me' })
        const root = document.querySelector('.monaco-editor')
        window.monaco = {
          editor: {
            getEditors: () => [
              {
                getDomNode: () => root,
                getModel: () => ({ getValue: () => LONG }),
              },
            ],
          },
        }
      },
    )
    expect(monaco?.text).toBe('find me')
  })

  it('reads the whole CodeMirror 5 model, not only the hidden textarea', async () => {
    const read = await readNode(
      '<div class="CodeMirror"><textarea role="textbox">gamma</textarea></div>',
      'textarea',
      (el) => {
        const wrapper = el.parentElement
        if (wrapper)
          Object.assign(wrapper, {
            CodeMirror: { getValue: () => LONG },
          })
      },
    )
    expect(read?.text).toBe(LONG)
    expect(read?.length).toBe(LONG.length)
  })

  it('reads the whole CodeMirror 6 document, not only the visible lines', async () => {
    const read = await readNode(
      '<div class="cm-editor"><div class="cm-content" role="textbox"><div class="cm-line">first line</div></div></div>',
      '.cm-content',
      (el) => {
        Object.defineProperty(el, 'isContentEditable', { value: true })
        Object.defineProperty(el, 'innerText', { value: 'first line' })
        Object.assign(el, {
          cmTile: {
            root: { view: { state: { doc: { toString: () => LONG } } } },
          },
        })
      },
    )
    expect(read?.text).toBe(LONG)
    expect(read?.length).toBe(LONG.length)
  })

  it('reads a Monaco model when the page exposes its editor API', async () => {
    const read = await readNode(
      '<div class="monaco-editor"><div class="native-edit-context" role="textbox"></div><div class="view-lines">first line</div></div>',
      '.native-edit-context',
      (el, document, window) => {
        const root = document.querySelector('.monaco-editor')
        window.monaco = {
          editor: {
            getEditors: () => [
              {
                getDomNode: () => root,
                getModel: () => ({ getValue: () => LONG }),
              },
            ],
          },
        }
        void el
      },
    )
    expect(read?.text).toBe(LONG)
    expect(read?.length).toBe(LONG.length)
  })

  it('reads the visible lines of a Monaco editor without its API as partial', async () => {
    const read = await readNode(
      '<div class="monaco-editor"><div class="native-edit-context" role="textbox"></div><div class="view-lines">first line</div></div>',
      '.native-edit-context',
      () => {},
    )
    expect(read).toMatchObject({ text: 'first line', partial: true })
  })
})

describe('isPartOfRichTextEditor', () => {
  /** What the page answers for `[data-ref]` in `html`. */
  async function isPart(html: string) {
    const { document } = parseHTML(`<main>${html}</main>`)
    for (const el of document.querySelectorAll('*')) {
      const own = el.closest('[contenteditable]')
      Object.defineProperty(el, 'isContentEditable', {
        value: own !== null && own.getAttribute('contenteditable') !== 'false',
      })
      Object.defineProperty(el, 'getClientRects', {
        value: () => (el.closest('[style*="display:none"]') ? [] : [{}]),
      })
    }
    const node = document.querySelector('[data-ref]')
    const session = {
      DOM: { resolveNode: async () => ({ object: { objectId: 'node' } }) },
      Runtime: {
        callFunctionOn: async (a: { functionDeclaration: string }) => ({
          result: {
            value: new Function(`return (${a.functionDeclaration})`)().call(
              node,
            ),
          },
        }),
      },
    } as unknown as ProtocolApi
    return isPartOfRichTextEditor(session, 1)
  }

  it('is true for one paragraph of several, and beside a picture', async () => {
    expect(
      await isPart(
        '<div contenteditable="true"><p>One</p><p data-ref>Two</p></div>',
      ),
    ).toBe(true)
    expect(
      await isPart(
        '<div contenteditable="true"><img src="a.png"><p data-ref>Two</p></div>',
      ),
    ).toBe(true)
  })

  it('is true for one cell of a table, also when the others are empty', async () => {
    for (const row of [
      '<td data-ref>One</td><td></td>',
      '<td><p data-ref>One</p></td><td><br></td>',
      '<td data-ref></td></tr><tr><td></td>',
    ]) {
      const html = `<div contenteditable="true"><table><tr>${row}</tr></table></div>`
      expect([html, await isPart(html)]).toEqual([html, true])
    }
  })

  it('is false for the editor itself and for all that it holds', async () => {
    for (const html of [
      '<div contenteditable="true" data-ref><p>One</p><p>Two</p></div>',
      '<div contenteditable="true"><p data-ref><br></p></div>',
      '<div contenteditable="true"><p data-ref>Only</p>\n</div>',
      '<div contenteditable="true"><table><tr><td data-ref>Only</td></tr></table></div>',
      '<div contenteditable="true"><table data-ref><tr><td>One</td><td></td></tr></table></div>',
      '<div contenteditable="true"><p data-ref>Only</p><input type="hidden" value="x"><textarea style="display:none"></textarea></div>',
      '<div contenteditable="true"><p><span data-slate-placeholder>Write</span><span data-ref>\uFEFF</span></p></div>',
    ]) {
      expect([html, await isPart(html)]).toEqual([html, false])
    }
  })

  it('is false for a field or an editor of its own inside an editor', async () => {
    for (const html of [
      '<div contenteditable="true"><p>One</p><input data-ref></div>',
      '<div contenteditable="true"><p>One</p><div contenteditable="false"><b contenteditable="true" data-ref>Caption</b></div></div>',
    ]) {
      expect([html, await isPart(html)]).toEqual([html, false])
    }
  })
})

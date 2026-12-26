import type { ProtocolApi } from '@roo/cdp-protocol/protocol-api'
import type { Observer } from '../observer/observer'
import type { PageManager } from '../pages'
import { Input } from './input'

class FakeKeyboardEvent {
  constructor(readonly type: string) {}
}

class FakeField {
  readonly localName = 'input'
  readonly tagName = 'INPUT'
  readonly nodeType = 1
  readonly disabled = false
  readonly readOnly = false
  readonly form = null
  isConnected = true
  value = ''
  selected = false
  onInput: () => void = () => {}

  constructor(
    readonly ownerDocument: FakeDocument,
    readonly type: string,
    readonly maxLength: number,
  ) {}
  matches = () => false
  getRootNode = () => this.ownerDocument
  contains = (other: unknown) => other === this
  dispatchEvent = () => true
  focus() {
    this.ownerDocument.activeElement = this
  }
  select() {
    this.selected = true
  }
  insert(text: string) {
    const value = (this.selected ? '' : this.value) + text
    this.selected = false
    if (this.maxLength > 0 && value.length > this.maxLength) return
    this.value = value
    this.onInput()
  }
}

interface FakeDocument {
  activeElement: unknown
  defaultView: { origin: string }
  execCommand(command: string, ui: boolean, text: string): void
  querySelectorAll(): FakeField[]
}

/**
 * A page with one field, or a row of boxes, and next to it a frame from another
 * site. With `steals` the frame takes the keyboard back whenever it can. Keys go
 * to what has the focus and scripts run for real, both as in the browser.
 */
export function pageWithFrame(
  opts: {
    type?: string
    boxes?: number
    steals?: boolean
    origin?: string
  } = {},
) {
  const frame = { localName: 'iframe', got: '' }
  const page = { gone: false }
  const doc: FakeDocument = {
    activeElement: null,
    defaultView: { origin: opts.origin ?? 'https://example.com' },
    execCommand: (_command, _ui, text) => {
      if (doc.activeElement instanceof FakeField) doc.activeElement.insert(text)
    },
    querySelectorAll: () => fields,
  }
  const fields = Array.from(
    { length: opts.boxes ?? 1 },
    () => new FakeField(doc, opts.type ?? 'text', opts.boxes ? 1 : -1),
  )
  const steal = () => {
    if (opts.steals) doc.activeElement = frame
  }
  const handles = new Map<string, unknown>([['field', fields[0]]])
  const alive = () => {
    if (page.gone) throw new Error('CDP error: No node with given id found')
  }
  const session = {
    Page: {
      getFrameTree: async () => ({ frameTree: { frame: { id: 'main' } } }),
      createIsolatedWorld: async () => ({ executionContextId: 1 }),
    },
    DOM: {
      scrollIntoViewIfNeeded: async () => ({}),
      getContentQuads: async () => ({
        quads: [[0, 0, 100, 0, 100, 20, 0, 20]],
      }),
      resolveNode: async () => {
        alive()
        return { object: { objectId: 'field' } }
      },
    },
    Runtime: {
      releaseObject: async () => ({}),
      callFunctionOn: async (call: {
        functionDeclaration: string
        objectId: string
        arguments?: { value: unknown }[]
        returnByValue?: boolean
      }) => {
        alive()
        const fn = new Function(
          'KeyboardEvent',
          `return ${call.functionDeclaration}`,
        )(FakeKeyboardEvent)
        const stealing = setInterval(steal, 1)
        const value = await fn.apply(
          handles.get(call.objectId),
          call.arguments?.map((argument) => argument.value) ?? [],
        )
        clearInterval(stealing)
        alive()
        if (typeof value !== 'function') return { result: { value } }
        handles.set('returned', value)
        return { result: { objectId: 'returned' } }
      },
    },
    Input: {
      dispatchMouseEvent: async () => {
        fields[0]?.focus()
      },
      dispatchKeyEvent: async (key: { type: string; text?: string }) => {
        alive()
        if (key.type === 'keyDown' && key.text) {
          if (doc.activeElement === frame) frame.got += key.text
          else doc.execCommand('insertText', false, key.text)
        }
        if (key.type === 'keyUp') steal()
      },
    },
  } as unknown as ProtocolApi
  const observer = {
    resolveRef: async () => ({ session, backendNodeId: 7 }),
    lastRefs: new Map(),
  } as unknown as Observer
  const pages = {
    getSession: async () => ({ session }),
  } as unknown as PageManager
  return { page, frame, fields, input: new Input(observer, pages, 1) }
}

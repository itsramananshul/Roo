import type { ProtocolApi } from '@roo/cdp-protocol/protocol-api'
import type { Observer } from '../observer/observer'
import type { PageManager } from '../pages'
import { Input } from './input'

class FakeEvent {
  readonly data?: string
  constructor(
    readonly type: string,
    init?: { data?: string },
  ) {
    this.data = init?.data
  }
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
  /** The page's listener; false when it cancels the event. */
  onEvent: (event: FakeEvent) => boolean = () => true

  constructor(
    readonly ownerDocument: FakeDocument,
    readonly type: string,
    readonly maxLength: number,
  ) {}
  matches = () => false
  getRootNode = () => this.ownerDocument
  contains = (other: unknown) => other === this
  dispatchEvent = (event: FakeEvent) => this.onEvent(event)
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
 * site. With `steals` the frame takes the keyboard back whenever it can. With
 * `stopsTimers` the page has its own setTimeout, which never fires. Keys go to
 * what has the focus and scripts run for real, both as in the browser.
 */
export function pageWithFrame(
  opts: {
    type?: string
    boxes?: number
    steals?: boolean
    stopsTimers?: boolean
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
  const handles = new Map<string, unknown>([
    ['field', fields[0]],
    ["field in the page's own world", fields[0]],
  ])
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
      resolveNode: async (node: { executionContextId?: number }) => {
        alive()
        const objectId = node.executionContextId
          ? 'field'
          : "field in the page's own world"
        return { object: { objectId } }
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
        const isStopped = opts.stopsTimers && call.objectId !== 'field'
        const fn = new Function(
          'KeyboardEvent',
          'InputEvent',
          'setTimeout',
          `return ${call.functionDeclaration}`,
        )(FakeEvent, FakeEvent, isStopped ? () => 0 : setTimeout)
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

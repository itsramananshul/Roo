import { afterAll, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import type { BrowserSession } from '@roo/browser-core/core/session'
import { drop } from './drop'
import { executeTool } from './framework'

const dir = mkdtempSync(join(tmpdir(), 'drop-events-'))
const fileA = join(dir, 'a.txt')
const fileB = join(dir, 'b.txt')
const folder = join(dir, 'folder')
writeFileSync(fileA, 'a')
writeFileSync(fileB, 'b')
mkdirSync(folder)

interface FakeFile {
  name: string
  path: string
  type: string
}

type TransferData = {
  files?: string[]
  items?: Array<{ mimeType: string; data: string }>
}

class FakeEvent {
  type: string
  bubbles: boolean
  cancelable: boolean
  defaultPrevented = false
  stopped = false
  immediateStopped = false
  target: unknown
  currentTarget: unknown
  path: unknown[] = []
  dataTransfer: unknown
  clientX = 0
  clientY = 0
  constructor(
    type: string,
    options: {
      bubbles?: boolean
      cancelable?: boolean
      composed?: boolean
      dataTransfer?: unknown
      clientX?: number
      clientY?: number
    } = {},
  ) {
    this.type = type
    this.bubbles = options.bubbles ?? false
    this.cancelable = options.cancelable ?? false
    this.dataTransfer = options.dataTransfer
    this.clientX = options.clientX ?? 0
    this.clientY = options.clientY ?? 0
  }
  preventDefault() {
    if (this.cancelable) this.defaultPrevented = true
  }
  stopPropagation() {
    this.stopped = true
  }
  stopImmediatePropagation() {
    this.stopped = true
    this.immediateStopped = true
  }
  composedPath() {
    return this.path
  }
}

function makeDataTransfer(data: TransferData) {
  const items: Array<{
    kind: string
    type: string
    getAsFile: () => FakeFile | null
    webkitGetAsEntry: () => { name: string; isFile: boolean } | null
  }> = []
  const files: FakeFile[] = []
  const types: string[] = []
  const contents = new Map<string, string>()
  for (const item of data.items ?? []) {
    types.push(item.mimeType)
    contents.set(item.mimeType, item.data)
    items.push({
      kind: 'string',
      type: item.mimeType,
      getAsFile: () => null,
      webkitGetAsEntry: () => ({ name: item.mimeType, isFile: false }),
    })
  }
  for (const path of data.files ?? []) {
    const file = { name: basename(path), path, type: 'text/plain' }
    files.push(file)
    items.push({
      kind: 'file',
      type: '',
      getAsFile: () => file,
      webkitGetAsEntry: () => ({ name: file.name, isFile: true }),
    })
  }
  if (files.length > 0) types.push('Files')
  return {
    files,
    items,
    types,
    dropEffect: 'copy',
    getData: (type: string) => contents.get(type) ?? '',
    setData: (type: string, value: string) => {
      if (!types.includes(type)) types.push(type)
      contents.set(type, value)
    },
  }
}

/** DataTransfer created by page script: its entries are not from the disk. */
class ScriptedDataTransfer {
  files: FakeFile[] = []
  types: string[] = []
  items: Array<{
    kind: string
    type: string
    getAsFile: () => FakeFile | null
    webkitGetAsEntry: () => null
  }>
  constructor() {
    const items: ScriptedDataTransfer['items'] = []
    this.items = Object.assign(items, {
      add: (file: FakeFile) => {
        items.push({
          kind: 'file',
          type: '',
          getAsFile: () => file,
          webkitGetAsEntry: () => null,
        })
        this.files.push(file)
        if (!this.types.includes('Files')) this.types.push('Files')
      },
    })
  }
  setData(type: string, _value: string) {
    if (!this.types.includes(type)) this.types.push(type)
  }
}

type Listener = { fn: (event: FakeEvent) => void; capture: boolean }

class FakeTarget {
  protected readonly ownListeners = new Map<string, Listener[]>()
  document!: FakeDocument
  window!: FakeWindow
  parentNode: FakeTarget | null = null

  addEventListener(
    type: string,
    fn: (event: FakeEvent) => void,
    options?: boolean | { capture?: boolean },
  ) {
    const capture =
      typeof options === 'boolean' ? options : Boolean(options?.capture)
    const list = this.ownListeners.get(type) ?? []
    list.push({ fn, capture })
    this.ownListeners.set(type, list)
  }

  removeEventListener(
    type: string,
    fn: (event: FakeEvent) => void,
    options?: boolean | { capture?: boolean },
  ) {
    const capture =
      typeof options === 'boolean' ? options : Boolean(options?.capture)
    const list = this.ownListeners.get(type)
    if (!list) return
    this.ownListeners.set(
      type,
      list.filter((item) => item.fn !== fn || item.capture !== capture),
    )
  }

  private path(): FakeTarget[] {
    const path: FakeTarget[] = []
    let node: FakeTarget | null = this
    while (node) {
      path.push(node)
      node = node.parentNode
    }
    if (this.document) {
      if (!path.includes(this.document)) path.push(this.document)
      if (!path.includes(this.window)) path.push(this.window)
    }
    return path
  }

  dispatchEvent(event: FakeEvent): boolean {
    const path = this.path()
    event.path = path
    let targetSeen = false
    const call = (at: FakeTarget, capture: boolean) => {
      const list = at.ownListeners.get(event.type) ?? []
      for (const item of list) {
        if (item.capture !== capture) continue
        if (!targetSeen) {
          event.target = this
          targetSeen = true
        }
        event.currentTarget = at
        item.fn(event)
        if (event.immediateStopped) break
      }
    }
    for (const at of [...path].reverse()) {
      if (event.stopped) break
      call(at, true)
    }
    if (!event.stopped) call(this, false)
    if (event.bubbles && !event.stopped) {
      for (const at of path.slice(1)) {
        if (event.stopped) break
        call(at, false)
      }
    }
    return !event.defaultPrevented
  }
}

class FakeElement extends FakeTarget {
  readonly attributes = new Map<string, string>()
  children: FakeElement[] = []
  readonly style = { cssText: '' }
  files: FakeFile[] = []
  value = ''
  textContent = ''
  innerHTML = ''
  classList?: unknown

  localName: string

  constructor(localName: string, document: FakeDocument) {
    super()
    this.localName = localName
    this.document = document
    this.window = document.window
  }

  get ownerDocument() {
    return this.document
  }

  get isContentEditable() {
    return this.getAttribute('contenteditable') !== null
  }

  get type() {
    return this.getAttribute('type') ?? 'text'
  }
  set type(value: string) {
    this.setAttribute('type', value)
  }
  get multiple() {
    return this.hasAttribute('multiple')
  }
  set multiple(value: boolean) {
    if (value) this.setAttribute('multiple', '')
    else this.attributes.delete('multiple')
  }
  get webkitdirectory() {
    return this.hasAttribute('webkitdirectory')
  }
  set webkitdirectory(value: boolean) {
    if (value) this.setAttribute('webkitdirectory', '')
    else this.attributes.delete('webkitdirectory')
  }
  get disabled() {
    return this.hasAttribute('disabled')
  }

  getAttribute(name: string) {
    return this.attributes.get(name) ?? null
  }
  setAttribute(name: string, value: string) {
    this.attributes.set(name, String(value))
  }
  hasAttribute(name: string) {
    return this.attributes.has(name)
  }
  matches(selector: string) {
    if (selector === ':disabled') return this.disabled
    if (selector === 'input[type=file]') {
      return this.localName === 'input' && this.type === 'file'
    }
    return false
  }
  appendChild(child: FakeElement) {
    child.parentNode = this
    this.children.push(child)
    return child
  }
  remove() {
    const parent = this.parentNode as FakeElement | null
    if (parent?.children)
      parent.children = parent.children.filter((c) => c !== this)
    this.parentNode = null
  }
}

class FakeDocument extends FakeTarget {
  readonly documentElement: FakeElement
  readonly body: FakeElement
  constructor(override readonly window: FakeWindow) {
    super()
    this.document = this
    this.documentElement = new FakeElement('html', this)
    this.documentElement.parentNode = this
    this.body = new FakeElement('body', this)
    this.body.parentNode = this.documentElement
  }
  get defaultView() {
    return this.window
  }
  createElement(tag: string) {
    return new FakeElement(tag, this)
  }
}

class FakeWindow extends FakeTarget {
  constructor(document: FakeDocument) {
    super()
    this.document = document
    this.window = this
    this.parentNode = null
  }
}

function makePage(html: string) {
  const window = new FakeWindow(undefined as unknown as FakeDocument)
  const document = new FakeDocument(window)
  ;(window as unknown as { document: FakeDocument }).document = document
  const target = document.createElement('div')
  target.setAttribute('id', 'target')
  if (html.includes('textarea')) target.localName
  document.body.appendChild(target)
  const calls: string[] = []
  const handles = new Map<string, FakeElement>()
  let nextHandle = 1
  let dragAccepted = false

  const editable = () => {
    if (target.isContentEditable) return true
    if (target.localName === 'textarea') return true
    if (target.localName === 'input') {
      return /^(text|search|email|url|tel|password)$/.test(target.type)
    }
    return false
  }

  const insertDefault = (data: TransferData) => {
    if (!editable()) return
    if (target.localName === 'textarea' || target.localName === 'input') {
      target.value +=
        data.items?.find((item) => item.mimeType === 'text/plain')?.data ?? ''
      return
    }
    const htmlItem = data.items?.find((item) => item.mimeType === 'text/html')
    if (htmlItem) {
      target.innerHTML += htmlItem.data
      return
    }
    target.textContent +=
      data.items?.find((item) => item.mimeType === 'text/plain')?.data ?? ''
  }

  const dispatch = (type: string, data: TransferData) => {
    const event = new FakeEvent(type, {
      bubbles: true,
      cancelable: true,
      dataTransfer: makeDataTransfer(data),
      clientX: 50,
      clientY: 50,
    })
    target.dispatchEvent(event)
    return event
  }

  const session = {
    DOM: {
      scrollIntoViewIfNeeded: async () => ({}),
      getContentQuads: async () => ({
        quads: [[0, 0, 100, 0, 100, 50, 0, 50]],
      }),
      resolveNode: async () => ({ object: { objectId: 'target' } }),
      describeNode: async ({ objectId }: { objectId?: string }) => ({
        node: { backendNodeId: objectId === 'target' ? 5 : 6 },
      }),
      setFileInputFiles: async ({
        files,
        backendNodeId,
      }: {
        files: string[]
        backendNodeId: number
      }) => {
        calls.push(`DOM.setFileInputFiles ${files.length} ${backendNodeId}`)
        const input = [...handles.values()].find(
          (element) =>
            element.localName === 'input' &&
            element.getAttribute('data-roo-drop') !== null,
        )
        if (!input) return
        input.files = files.map((path) => ({
          name: basename(path),
          path,
          type: 'text/plain',
        }))
        input.dispatchEvent(
          new FakeEvent('input', { bubbles: true, composed: true }),
        )
        input.dispatchEvent(
          new FakeEvent('change', { bubbles: true, composed: true }),
        )
      },
    },
    Input: {
      dispatchDragEvent: async ({
        type,
        data,
      }: {
        type: string
        data: TransferData
      }) => {
        calls.push(`drag ${type}`)
        if (type === 'dragEnter') {
          dispatch('dragenter', data)
        } else if (type === 'dragOver') {
          const event = dispatch('dragover', data)
          const refused =
            (event.dataTransfer as { dropEffect?: string }).dropEffect ===
            'none'
          dragAccepted =
            !refused &&
            (event.defaultPrevented ||
              (target.localName === 'input' && target.type === 'file') ||
              (editable() && (data.items?.length ?? 0) > 0))
        } else if (type === 'drop' && dragAccepted) {
          const event = dispatch('drop', data)
          if (!event.defaultPrevented) insertDefault(data)
          dragAccepted = false
        } else if (type === 'dragCancel') {
          dragAccepted = false
        }
      },
    },
    Runtime: {
      callFunctionOn: async (params: {
        functionDeclaration: string
        objectId?: string
        arguments?: Array<{ value?: unknown; objectId?: string }>
        returnByValue?: boolean
      }) => {
        const element = params.objectId
          ? handles.get(params.objectId)
          : undefined
        if (!element) throw new Error('No element')
        const fn = new Function(`return (${params.functionDeclaration})`)() as (
          ...args: unknown[]
        ) => unknown
        const args = (params.arguments ?? []).map((argument) =>
          argument.objectId ? handles.get(argument.objectId) : argument.value,
        )
        const value = fn.apply(element, args)
        if (!params.returnByValue && value instanceof FakeElement) {
          const objectId = `handle-${nextHandle++}`
          handles.set(objectId, value)
          return { result: { objectId } }
        }
        return { result: { value } }
      },
      releaseObject: async () => ({}),
    },
  }
  handles.set('target', target)
  const browser = {
    observe: () => ({
      resolveRef: async () => ({ session, backendNodeId: 5 }),
    }),
    pages: { getInfo: () => undefined },
  } as unknown as BrowserSession
  return {
    document,
    window,
    target,
    calls,
    browser,
    setTag(tag: string, attributes: Record<string, string> = {}) {
      target.localName = tag
      for (const [name, value] of Object.entries(attributes)) {
        target.setAttribute(name, value)
      }
    },
  }
}

globalThis.DataTransfer = ScriptedDataTransfer as unknown as typeof DataTransfer
globalThis.DragEvent = FakeEvent as unknown as typeof DragEvent

afterAll(() => rmSync(dir, { recursive: true, force: true }))

describe('drop probe', () => {
  it('uses a native drop when the page stops dragover propagation', async () => {
    const page = makePage('')
    const log: string[] = []
    page.document.addEventListener('change', (event) => {
      const element = event.target as FakeElement
      if (element.matches?.('input[type=file]')) {
        log.push('SITE UPLOAD via change')
      }
    })
    page.target.addEventListener('dragover', (event) => {
      event.preventDefault()
      event.stopPropagation()
    })
    page.target.addEventListener('drop', (event) => {
      event.preventDefault()
      event.stopPropagation()
      const files = (event.dataTransfer as { files: FakeFile[] }).files
      log.push(`drop ${files.map((file) => file.name).join('+')}`)
    })

    const result = await executeTool(
      drop,
      { page: 1, ref: 'e4', files: [fileA, fileB] },
      { session: page.browser },
    )

    expect(result.isError).toBeFalsy()
    expect(result.structuredContent).toMatchObject({
      via: 'native',
      received: { files: 2, handled: true },
    })
    expect(log).toEqual(['drop a.txt+b.txt'])
    expect(
      page.calls.filter((call) => call.startsWith('DOM.setFileInputFiles')),
    ).toEqual([])
  })

  it('keeps filesystem entries for a stopPropagation drop box', async () => {
    const page = makePage('')
    let entries = -1
    page.target.addEventListener('dragover', (event) => {
      event.preventDefault()
      event.stopPropagation()
    })
    page.target.addEventListener('drop', (event) => {
      event.preventDefault()
      event.stopPropagation()
      const items = (
        event.dataTransfer as {
          items: Array<{ webkitGetAsEntry: () => unknown }>
        }
      ).items
      entries = items
        .map((item) => item.webkitGetAsEntry())
        .filter(Boolean).length
    })

    const result = await executeTool(
      drop,
      { page: 1, ref: 'e4', files: [fileA] },
      { session: page.browser },
    )

    expect(result.isError).toBeFalsy()
    expect(entries).toBe(1)
    expect(result.structuredContent).toMatchObject({ via: 'native' })
  })

  it('does not push files into a drop box that refuses them', async () => {
    const page = makePage('')
    let drops = 0
    page.target.addEventListener('dragover', (event) => {
      event.preventDefault()
      ;(event.dataTransfer as { dropEffect: string }).dropEffect = 'none'
    })
    page.target.addEventListener('drop', (event) => {
      event.preventDefault()
      drops++
    })
    const result = await executeTool(
      drop,
      { page: 1, ref: 'e4', file: fileA },
      { session: page.browser },
    )
    expect(result.isError).toBeFalsy()
    expect(drops).toBe(0)
    const text = (result.content as { text?: string }[])
      .map((item) => item.text ?? '')
      .join('')
    expect(text).toContain('refused the drop')
    expect(text).not.toContain('handled the drop')
    expect(result.structuredContent).toMatchObject({
      refused: true,
      received: { handled: false },
    })
    expect(
      page.calls.filter((call) => call.startsWith('DOM.setFileInputFiles')),
    ).toEqual([])
  })

  it('drops an existing folder natively without refusing it', async () => {
    const page = makePage('')
    const names: string[] = []
    page.target.addEventListener('dragover', (event) => {
      event.preventDefault()
    })
    page.target.addEventListener('drop', (event) => {
      event.preventDefault()
      const files = (event.dataTransfer as { files: FakeFile[] }).files
      names.push(...files.map((file) => file.name))
    })
    const result = await executeTool(
      drop,
      { page: 1, ref: 'e4', file: folder },
      { session: page.browser },
    )
    expect(result.isError).toBeFalsy()
    expect(result.structuredContent).toMatchObject({
      via: 'native',
      received: { handled: true, files: 1 },
    })
    expect(names).toEqual(['folder'])
  })

  it('says it cannot script a folder when the target refuses the native drop', async () => {
    const page = makePage('')
    const result = await executeTool(
      drop,
      { page: 1, ref: 'e4', file: folder },
      { session: page.browser },
    )
    expect(result.isError).toBeFalsy()
    const text = (result.content as { text?: string }[])
      .map((item) => item.text ?? '')
      .join('')
    expect(text).toContain('cannot carry folders')
    expect(text).toContain('nothing was dropped')
    expect(
      page.calls.filter((call) => call.startsWith('DOM.setFileInputFiles')),
    ).toEqual([])
  })

  it('drops text into a textarea with no script', async () => {
    const page = makePage('')
    page.setTag('textarea')
    const result = await executeTool(
      drop,
      { page: 1, ref: 'e4', text: 'hello' },
      { session: page.browser },
    )
    expect(result.isError).toBeFalsy()
    expect(page.target.value).toBe('hello')
    expect(result.structuredContent).toMatchObject({ via: 'native' })
  })

  it('drops html into a contenteditable with no script', async () => {
    const page = makePage('')
    page.setTag('div', { contenteditable: '' })
    const result = await executeTool(
      drop,
      { page: 1, ref: 'e4', html: '<b>hello</b>' },
      { session: page.browser },
    )
    expect(result.isError).toBeFalsy()
    expect(page.target.innerHTML).toContain('<b>hello</b>')
    expect(result.structuredContent).toMatchObject({ via: 'native' })
  })
})

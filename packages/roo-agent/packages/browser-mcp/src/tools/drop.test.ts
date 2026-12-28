import { afterAll, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { actingFor, currentActor } from '@roo/browser-core/core/actor'
import type { BrowserSession } from '@roo/browser-core/core/session'
import { dataItems, drop } from './drop'
import { executeTool } from './framework'

const dir = mkdtempSync(join(tmpdir(), 'drop-test-'))
const file = join(dir, 'photo.png')
const secondFile = join(dir, 'second.png')
writeFileSync(file, 'png')
writeFileSync(secondFile, 'png2')
afterAll(() => rmSync(dir, { recursive: true, force: true }))

interface FakeOptions {
  accepts?: boolean
  nativeFiles?: boolean
}

function fakeBrowser(options: FakeOptions = {}) {
  const calls: string[] = []
  const points: Array<{ type: string; x?: number; y?: number }> = []
  let probe:
    | {
        overs: number
        accepted: boolean
        steady: number
        input: boolean
        drop: boolean
        files: number
        types: string[]
      }
    | undefined
  const session = {
    DOM: {
      scrollIntoViewIfNeeded: async () => ({}),
      getContentQuads: async () => ({
        quads: [[0, 0, 100, 0, 100, 50, 0, 50]],
      }),
      resolveNode: async () => ({ object: { objectId: 'target' } }),
      describeNode: async () => ({ node: { backendNodeId: 77 } }),
      getNodeForLocation: async () => ({ backendNodeId: 5 }),
      setFileInputFiles: async (params: { files: string[] }) => {
        calls.push(`DOM.setFileInputFiles ${params.files.length}`)
      },
    },
    Input: {
      dispatchDragEvent: async (params: {
        type: string
        x?: number
        y?: number
        data: { files?: string[]; items: Array<{ mimeType: string }> }
      }) => {
        calls.push(`drag ${params.type}`)
        points.push({ type: params.type, x: params.x, y: params.y })
        if (!probe) return
        if (params.type === 'dragOver') {
          probe.overs++
          probe.accepted = options.accepts ?? true
          probe.steady++
        }
        if (params.type === 'drop') {
          probe.drop = true
          probe.files = options.nativeFiles
            ? (params.data.files?.length ?? 0)
            : 0
          probe.types = params.data.items.map((item) => item.mimeType)
        }
      },
    },
    Runtime: {
      callFunctionOn: async (params: {
        functionDeclaration: string
        arguments?: Array<{ value?: unknown }>
      }) => {
        const fn = params.functionDeclaration
        if (fn.includes('addEventListener')) {
          probe = {
            overs: 0,
            accepted: false,
            steady: 0,
            input: false,
            drop: false,
            files: 0,
            types: [],
          }
          return { result: { value: true } }
        }
        if (fn.includes('rec.remove') || fn.includes('defaultView[key]')) {
          return { result: { value: probe ? { ...probe } : null } }
        }
        if (fn.includes("createElement('input')")) {
          calls.push('create input')
          return { result: { objectId: 'input' } }
        }
        if (fn.includes('new DataTransfer')) {
          calls.push('synthetic drop')
          if (currentActor()?.acting) calls.push('by the agent')
          return {
            result: { value: { files: 1, types: ['Files'], handled: true } },
          }
        }
        if (fn.includes('this.remove()')) calls.push('remove input')
        return { result: {} }
      },
      releaseObject: async () => ({}),
    },
  }
  const browser = {
    observe: () => ({
      resolveRef: async () => ({ session, backendNodeId: 5 }),
    }),
    pages: {
      getInfo: () => undefined,
      getSession: async () => ({ session }),
    },
  } as unknown as BrowserSession
  return { browser, calls, points }
}

class PageElement extends EventTarget {
  accepts = false
}

class FileInput extends PageElement {
  localName = 'input'
  type = 'file'
  webkitdirectory = false
  disabled = false
  files: string[] = []
  constructor(readonly multiple: boolean) {
    super()
  }
  matches(selector: string) {
    return selector === ':disabled' && this.disabled
  }
}

/**
 * Runs the tool's page functions for real on a small stand-in page. Like the
 * browser, a dragOver that finds a new element under the pointer reaches the
 * page as dragenter/dragleave only, and drop goes to the last dragover element.
 */
function fakePage(options: {
  under: (overs: number) => PageElement
  onDrop?: (element: PageElement, files: string[]) => void
}) {
  const calls: string[] = []
  const win = Object.assign(new EventTarget(), {})
  const page = { gone: false }
  const targetNode = {
    ownerDocument: { defaultView: win },
  }
  let current: PageElement | undefined
  let accepted = false
  let overs = 0
  const fire = (type: string, element: PageElement, files: string[]) => {
    const event = Object.assign(new Event(type, { cancelable: true }), {
      dataTransfer: { files, types: ['Files'] },
    })
    event.composedPath = () => [element, win]
    if (type === 'dragover' && element.accepts) event.preventDefault()
    win.dispatchEvent(event)
    return event.defaultPrevented
  }
  const { browser } = fakeBrowser()
  const session = {
    DOM: {
      scrollIntoViewIfNeeded: async () => ({}),
      getContentQuads: async () => ({
        quads: [[0, 0, 100, 0, 100, 50, 0, 50]],
      }),
      resolveNode: async () => ({ object: { objectId: 'target' } }),
      describeNode: async () => ({ node: { backendNodeId: 77 } }),
      getNodeForLocation: async () => ({ backendNodeId: 5 }),
      setFileInputFiles: async () => ({}),
    },
    Input: {
      dispatchDragEvent: async (params: {
        type: string
        data: { files?: string[] }
      }) => {
        calls.push(params.type)
        const files = params.data.files ?? []
        if (params.type === 'dragEnter') current = options.under(0)
        if (params.type === 'dragOver') {
          const element = options.under(++overs)
          if (element === current) accepted = fire('dragover', element, files)
          current = element
        }
        if (params.type === 'drop' && current) {
          if (accepted) fire('drop', current, files)
          options.onDrop?.(current, files)
        }
      },
    },
    Runtime: {
      callFunctionOn: async (params: {
        functionDeclaration: string
        arguments?: Array<{ value?: unknown }>
      }) => {
        if (page.gone) throw new Error('Cannot find context with specified id')
        const fn = params.functionDeclaration
        if (fn.includes("createElement('input')")) {
          return { result: { objectId: 'input' } }
        }
        if (fn.includes('new DataTransfer')) {
          calls.push('synthetic')
          return {
            result: { value: { files: 1, types: ['Files'], handled: false } },
          }
        }
        if (fn.includes('this.remove()')) return { result: {} }
        const value = new Function(`return (${fn})`)().apply(
          targetNode,
          (params.arguments ?? []).map((argument) => argument.value),
        )
        return { result: { value } }
      },
      releaseObject: async () => ({}),
    },
  }
  Object.assign(browser, {
    observe: () => ({
      resolveRef: async () => ({ session, backendNodeId: 5 }),
    }),
  })
  return { browser, calls, page }
}

describe('drop tool', () => {
  it('drops on a layer that opens once the drag has begun', async () => {
    const button = new PageElement()
    const layer = Object.assign(new PageElement(), { accepts: true })
    const dropped: PageElement[] = []
    const { browser, calls } = fakePage({
      under: (overs) => (overs === 0 ? button : layer),
      onDrop: (element) => dropped.push(element),
    })
    const result = await executeTool(
      drop,
      { page: 1, ref: 'e4', file },
      { session: browser },
    )
    expect(dropped).toHaveLength(1)
    expect(dropped[0]).toBe(layer)
    expect(calls).not.toContain('synthetic')
    expect(result.structuredContent).toMatchObject({
      via: 'native',
      received: { files: 1, handled: true },
    })
  })

  it('waits for the layer when the page behind it accepts drags too', async () => {
    const button = Object.assign(new PageElement(), { accepts: true })
    const layer = Object.assign(new PageElement(), { accepts: true })
    const dropped: PageElement[] = []
    const { browser } = fakePage({
      under: (overs) => (overs < 2 ? button : layer),
      onDrop: (element) => dropped.push(element),
    })
    await executeTool(drop, { page: 1, ref: 'e4', file }, { session: browser })
    expect(dropped).toHaveLength(1)
    expect(dropped[0]).toBe(layer)
  })

  it('builds drag items from text, html and url', () => {
    expect(dataItems({ text: 'a', url: 'https://x.test' })).toEqual([
      { mimeType: 'text/plain', data: 'a' },
      { mimeType: 'text/uri-list', data: 'https://x.test' },
    ])
  })

  it('drops on a file input, which takes files without any page script', async () => {
    const input = new FileInput(false)
    const { browser, calls } = fakePage({
      under: () => input,
      onDrop: (_, files) => {
        input.files = files
        input.dispatchEvent(new Event('input'))
        input.dispatchEvent(new Event('change'))
      },
    })
    const result = await executeTool(
      drop,
      { page: 1, ref: 'e4', file },
      { session: browser },
    )
    expect(input.files).toEqual([file])
    expect(calls).not.toContain('synthetic')
    expect(result.structuredContent).toMatchObject({
      via: 'native',
      received: { files: 1, handled: true },
    })
  })

  it('does not say the page got files that no one took', async () => {
    // The browser would open the files of a native drop on these inputs.
    const single = new FileInput(false)
    const off = Object.assign(new FileInput(true), { disabled: true })
    const folder = Object.assign(new FileInput(true), { webkitdirectory: true })
    for (const input of [single, off, folder]) {
      const { browser, calls } = fakePage({ under: () => input })
      const result = await executeTool(
        drop,
        { page: 1, ref: 'e4', files: [file, secondFile] },
        { session: browser },
      )
      expect(calls).not.toContain('drop')
      expect((result.content[0] as { text: string }).text).toContain(
        'the page did not react to it',
      )
      expect(result.structuredContent).toMatchObject({
        received: { files: 0, handled: false },
      })
    }
  })

  it('reports a drop that makes the page load another page, without a retry', async () => {
    const zone = Object.assign(new PageElement(), { accepts: true })
    let uploads = 0
    const { browser, calls, page } = fakePage({
      under: () => zone,
      onDrop: () => {
        uploads++
        page.gone = true
      },
    })
    const result = await executeTool(
      drop,
      { page: 1, ref: 'e4', file },
      { session: browser },
    )
    expect(result.isError).toBeFalsy()
    expect(uploads).toBe(1)
    expect(calls).not.toContain('synthetic')
    expect((result.content[0] as { text: string }).text).toContain(
      'reloaded or opened another page',
    )
  })

  it('uses the native drop when the page receives the files', async () => {
    const { browser, calls } = fakeBrowser({ nativeFiles: true })
    const result = await executeTool(
      drop,
      { page: 1, ref: 'e4', file },
      { session: browser },
    )
    expect(result.isError).toBeFalsy()
    expect(calls).toEqual([
      'drag dragEnter',
      'drag dragOver',
      'drag dragOver',
      'drag drop',
    ])
    expect(result.structuredContent).toMatchObject({
      via: 'native',
      files: 1,
      received: { files: 1 },
    })
  })

  it('falls back to a synthetic drop with real files when native files are dropped', async () => {
    const { browser, calls } = fakeBrowser({ nativeFiles: false })
    const result = await executeTool(
      drop,
      { page: 1, ref: 'e4', files: [file] },
      { session: browser },
    )
    expect(calls).toEqual([
      'drag dragEnter',
      'drag dragOver',
      'drag dragOver',
      'drag drop',
      'create input',
      'DOM.setFileInputFiles 1',
      'synthetic drop',
      'remove input',
    ])
    expect(result.structuredContent).toMatchObject({
      via: 'synthetic',
      received: { files: 1, handled: true },
    })
  })

  it('counts a synthetic drop as something the agent does in the page', async () => {
    const { browser, calls } = fakeBrowser({ nativeFiles: false })
    await actingFor({ id: 'agent', acting: false }, () =>
      executeTool(
        drop,
        { page: 1, ref: 'e4', files: [file] },
        { session: browser },
      ),
    )
    expect(calls).toContain('by the agent')
  })

  it('cancels the native drag when the target does not accept it', async () => {
    const { browser, calls } = fakeBrowser({ accepts: false })
    const result = await executeTool(
      drop,
      { page: 1, ref: 'e4', text: 'hello' },
      { session: browser },
    )
    expect(calls).not.toContain('drag drop')
    expect(calls.indexOf('drag dragCancel')).toBeLessThan(
      calls.indexOf('synthetic drop'),
    )
    expect((result.content[0] as { text: string }).text).toContain(
      'did not accept a native drag',
    )
  })

  it('refuses when another element covers the drop target', async () => {
    const dragged: string[] = []
    const session = {
      DOM: {
        scrollIntoViewIfNeeded: async () => ({}),
        getContentQuads: async () => ({
          quads: [[0, 0, 100, 0, 100, 50, 0, 50]],
        }),
        getNodeForLocation: async () => ({ backendNodeId: 99 }),
        resolveNode: async ({ backendNodeId }: { backendNodeId: number }) => ({
          object: { objectId: `obj-${backendNodeId}` },
        }),
      },
      Page: {
        getLayoutMetrics: async () => ({
          cssLayoutViewport: {
            clientWidth: 1000,
            clientHeight: 800,
            pageX: 0,
            pageY: 0,
          },
        }),
      },
      Runtime: {
        callFunctionOn: async (params: { functionDeclaration: string }) =>
          params.functionDeclaration.includes('isShadowHost')
            ? { result: { value: '<div#y> "Cover"' } }
            : { result: { value: true } },
        releaseObject: async () => ({}),
      },
      Input: {
        dispatchDragEvent: async (params: { type: string }) => {
          dragged.push(params.type)
        },
      },
    }
    const browser = {
      observe: () => ({
        resolveRef: async () => ({ session, backendNodeId: 5 }),
      }),
      pages: { getInfo: () => undefined },
    } as unknown as BrowserSession
    const result = await executeTool(
      drop,
      { page: 1, ref: 'e4', file },
      { session: browser },
    )
    expect(result.isError).toBe(true)
    const text = (result.content as { text?: string }[])
      .map((item) => item.text ?? '')
      .join('')
    expect(text).toContain('covered by <div#y>')
    expect(text).toContain('nothing was dropped')
    expect(dragged).toEqual([])
  })

  it('drops at x and y when the target has no ref', async () => {
    const { browser, calls, points } = fakeBrowser({ nativeFiles: true })
    const result = await executeTool(
      drop,
      { page: 1, x: 120, y: 80, file },
      { session: browser },
    )
    expect(result.isError).toBeFalsy()
    expect(result.structuredContent).toMatchObject({
      page: 1,
      x: 120,
      y: 80,
      via: 'native',
      received: { files: 1, handled: true },
    })
    expect(points[0]).toEqual({ type: 'dragEnter', x: 120, y: 80 })
    expect(calls).toContain('drag drop')
  })

  it('says so when what was at the point is gone', async () => {
    const { browser, calls } = fakeBrowser({ nativeFiles: true })
    const { session } = await browser.pages.getSession(1)
    Object.assign(session.DOM, {
      describeNode: async () => {
        throw new Error('Could not find node with given id')
      },
    })
    const result = await executeTool(
      drop,
      { page: 1, x: 120, y: 80, file },
      { session: browser },
    )
    expect(result.isError).toBe(true)
    expect(JSON.stringify(result.content)).toContain('nothing was dropped')
    expect(calls).toEqual([])
  })

  it('drops nothing at a point outside the visible page', async () => {
    const { browser, calls } = fakeBrowser({ nativeFiles: true })
    const { session } = await browser.pages.getSession(1)
    Object.assign(session, {
      Page: {
        getLayoutMetrics: async () => ({
          cssLayoutViewport: {
            pageX: 0,
            pageY: 0,
            clientWidth: 800,
            clientHeight: 600,
          },
        }),
      },
    })
    const result = await executeTool(
      drop,
      { page: 1, x: 120, y: 900, file },
      { session: browser },
    )
    expect(result.isError).toBe(true)
    expect(JSON.stringify(result.content)).toContain('outside the visible part')
    expect(calls).toEqual([])
  })

  it('refuses a ref and coordinates together, or half a point', async () => {
    const { browser, calls } = fakeBrowser()
    for (const args of [
      { page: 1, ref: 'e4', x: 120, y: 80, file },
      { page: 1, x: 120, file },
      { page: 1, y: 80, file },
    ]) {
      const result = await executeTool(drop, args, { session: browser })
      expect(result.isError).toBe(true)
    }
    expect(calls).toEqual([])
  })

  it('rejects missing files and empty drops', async () => {
    const { browser } = fakeBrowser()
    const missing = await executeTool(
      drop,
      { page: 1, ref: 'e4', file: join(dir, 'nope.png') },
      { session: browser },
    )
    expect(missing.isError).toBe(true)
    expect(
      (await executeTool(drop, { page: 1, ref: 'e4' }, { session: browser }))
        .isError,
    ).toBe(true)
  })
})

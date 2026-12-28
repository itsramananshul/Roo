/**
 * Test support for `crawl`, `fill_from_document` and `act`: a small fake of
 * the BrowserSession surface those tools use, backed by linkedom documents.
 * Snapshot refs are `data-ref` attributes (observe().resolveRef finds them),
 * and a `data-at="x,y"` attribute (from the top of the document, as CDP counts)
 * is what DOM.getNodeForLocation hits.
 *
 * Expressions and function declarations are executed from their source text,
 * as CDP would, with DOM globals bound to the page's document, so the
 * serialized in-page functions are exercised exactly as shipped. Timers run
 * immediately so DOM-idle waits do not slow the tests down.
 */

import type { BrowserSession } from '@roo/browser-core/core/session'
import { parseHTML } from 'linkedom'

export interface FakeResponse {
  status?: number
  body: string
  contentType?: string
  /** Serve this URL's content under another URL (a redirect). */
  redirect?: string
  /** The address is a file: it downloads and the tab stays where it was. */
  download?: boolean
  /** The address could not be loaded, e.g. net::ERR_CONNECTION_REFUSED. */
  failed?: string
}

export type FakeSite = Record<string, string | FakeResponse>

export interface FakePage {
  id: number
  url: string
  status: number
  document: Document
  window: Window & typeof globalThis
  /** Focus emulation is on: the background page counts as shown. */
  shown?: boolean
  /** How far the page is scrolled; not at all when absent. */
  scroll?: { x: number; y: number }
}

export interface FakeBrowser {
  session: BrowserSession
  pages: Map<number, FakePage>
  /** Every URL loaded by navigation, in order. */
  visits: string[]
  closed: number[]
  cdpCalls: Array<{ method: string; params?: Record<string, unknown> }>
  /** Input dispatched through session.input(page): method and arguments, in order. */
  inputCalls: Array<{ method: string; args: unknown[] }>
  /** Opens a page directly (for tools that act on an existing page). */
  open(url: string): number
}

type Hook = (page: FakePage) => void

/** The parts of `location` page code reads; about:blank has no origin. */
function locationOf(url: string): {
  href: string
  origin: string
  pathname: string
  search: string
  hash: string
} {
  try {
    const parsed = new URL(url)
    const { origin, pathname, search, hash } = parsed
    return { href: url, origin, pathname, search, hash }
  } catch {
    return { href: url, origin: '', pathname: '', search: '', hash: '' }
  }
}

/** Builds a fake browser serving `site`; `hooks` attach page behaviour (click handlers) after load. */
export function createFakeBrowser(
  site: FakeSite,
  hooks: Record<string, Hook> = {},
): FakeBrowser {
  const pages = new Map<number, FakePage>()
  const visits: string[] = []
  const closed: number[] = []
  const cdpCalls: FakeBrowser['cdpCalls'] = []
  const inputCalls: FakeBrowser['inputCalls'] = []
  let nextPage = 1
  let nextObject = 1
  let nextNode = 1
  const objects = new Map<string, unknown>()
  const nodeIds = new Map<unknown, number>()
  const nodes = new Map<number, unknown>()

  const load = (page: FakePage, url: string): string | undefined => {
    let entry = site[url]
    let finalUrl = url
    if (entry && typeof entry !== 'string' && entry.redirect) {
      finalUrl = new URL(entry.redirect, url).href
      entry = site[finalUrl]
    }
    const response: FakeResponse =
      entry === undefined
        ? { status: 404, body: '<html><body><h1>Not found</h1></body></html>' }
        : typeof entry === 'string'
          ? { body: entry }
          : entry
    const failed = response.failed
    const html =
      response.contentType && !response.contentType.includes('html')
        ? `<html><body><pre>${response.body.replace(/&/g, '&amp;').replace(/</g, '&lt;')}</pre></body></html>`
        : /<html/i.test(response.body)
          ? response.body
          : failed && !response.body
            ? `<html><head><title>This site can't be reached</title></head><body><h1>This site can't be reached</h1></body></html>`
            : `<html><body>${response.body}</body></html>`
    // linkedom needs an <html> root; browsers add one to any document.
    const { document, window } = parseHTML(html)
    page.document = document as unknown as Document
    page.window = window as unknown as Window & typeof globalThis
    page.url = failed ? 'chrome-error://chromewebdata/' : finalUrl
    page.status = failed ? 0 : (response.status ?? 200)
    visits.push(url)
    const hook = hooks[finalUrl]
    if (hook) hook(page)
    return failed
  }

  const blank = (): FakePage => {
    const { document, window } = parseHTML('<html><body></body></html>')
    return {
      id: nextPage++,
      url: 'about:blank',
      status: 200,
      document: document as unknown as Document,
      window: window as unknown as Window & typeof globalThis,
    }
  }

  const globalsFor = (page: FakePage) => {
    const immediate = (fn: () => void) => {
      queueMicrotask(fn)
      return 0 as unknown as ReturnType<typeof setTimeout>
    }
    return {
      document: page.document,
      window: page.window,
      location: locationOf(page.url),
      performance: {
        getEntriesByType: (type: string) =>
          type === 'navigation' ? [{ responseStatus: page.status }] : [],
      },
      fetch: async (input: string) => {
        const url = new URL(input, page.url).href
        const entry = site[url]
        const response =
          entry === undefined
            ? { status: 404, body: '' }
            : typeof entry === 'string'
              ? { status: 200, body: entry }
              : { status: entry.status ?? 200, body: entry.body }
        return {
          status: response.status,
          text: async () => response.body,
          headers: { get: () => '' },
        }
      },
      setTimeout: immediate,
      clearTimeout: () => undefined,
      MutationObserver: undefined,
      Event: (page.window as unknown as { Event: typeof Event }).Event,
      getComputedStyle: (element?: HTMLElement) => ({
        display: element?.style?.display || 'block',
        visibility: 'visible',
        opacity: '1',
      }),
      CSS: undefined,
    }
  }

  const run = (
    page: FakePage,
    source: string,
    self?: unknown,
    args: unknown[] = [],
  ) => {
    const globals = globalsFor(page)
    const names = Object.keys(globals)
    const factory = new Function(...names, `return (${source})`) as (
      ...values: unknown[]
    ) => unknown
    const value = factory(...Object.values(globals))
    if (self === undefined) return value
    return (value as (...a: unknown[]) => unknown).apply(self, args)
  }

  const remote = (value: unknown, byValue: boolean | undefined) => {
    if (byValue) return { result: { value } }
    if (value === null || value === undefined)
      return { result: { type: 'undefined' } }
    const objectId = `obj-${nextObject++}`
    objects.set(objectId, value)
    return { result: { objectId } }
  }

  const protocolFor = (page: FakePage) => ({
    Runtime: {
      evaluate: async (params: {
        expression: string
        returnByValue?: boolean
        awaitPromise?: boolean
      }) => {
        try {
          let value = run(page, params.expression)
          if (params.awaitPromise) value = await value
          return remote(value, params.returnByValue)
        } catch (error) {
          return {
            result: {},
            exceptionDetails: {
              text: String(error),
              exception: { description: String(error) },
            },
          }
        }
      },
      callFunctionOn: async (params: {
        objectId: string
        functionDeclaration: string
        arguments?: Array<{ value: unknown }>
        returnByValue?: boolean
      }) => {
        const self = objects.get(params.objectId)
        const value = run(
          page,
          params.functionDeclaration,
          self,
          (params.arguments ?? []).map((arg) => arg.value),
        )
        return remote(value, params.returnByValue)
      },
      getProperties: async (params: { objectId: string }) => {
        const value = objects.get(params.objectId) as unknown[]
        return {
          result: Array.from(value ?? []).map((item, index) => ({
            name: String(index),
            value: remote(item, false).result,
          })),
        }
      },
      releaseObjectGroup: async () => ({}),
      releaseObject: async () => ({}),
    },
    Emulation: {
      setFocusEmulationEnabled: async (params: { enabled: boolean }) => {
        page.shown = params.enabled
      },
    },
    Page: {
      getLayoutMetrics: async () => ({
        cssLayoutViewport: {
          pageX: page.scroll?.x ?? 0,
          pageY: page.scroll?.y ?? 0,
        },
      }),
    },
    DOM: {
      describeNode: async (params: {
        objectId?: string
        backendNodeId?: number
      }) => {
        const node =
          params.backendNodeId !== undefined
            ? nodes.get(params.backendNodeId)
            : objects.get(params.objectId ?? '')
        const el = node as
          | {
              tagName?: string
              nodeName?: string
              getAttribute?: (name: string) => string | null
            }
          | undefined
        const frameId = el?.getAttribute?.('data-frame') || undefined
        return {
          node: {
            backendNodeId: backendIdOf(node),
            nodeName: el?.tagName ?? el?.nodeName ?? '',
            ...(frameId && { frameId }),
          },
        }
      },
      getBoxModel: async (params: { backendNodeId: number }) => {
        const node = nodes.get(params.backendNodeId) as
          | { getAttribute?: (name: string) => string | null }
          | undefined
        const [x = 0, y = 0, w = 0, h = 0] = (
          node?.getAttribute?.('data-box') ?? '0,0,0,0'
        )
          .split(',')
          .map(Number)
        return {
          model: {
            content: [x, y, x + w, y, x + w, y + h, x, y + h],
          },
        }
      },
      resolveNode: async (params: { backendNodeId: number }) => {
        const node = nodes.get(params.backendNodeId)
        if (!node) return { object: {} }
        const objectId = `obj-${nextObject++}`
        objects.set(objectId, node)
        return { object: { objectId } }
      },
      getNodeForLocation: async (params: { x: number; y: number }) => {
        const hit = page.document.querySelector(
          `[data-at="${params.x},${params.y}"]`,
        )
        return hit ? { backendNodeId: backendIdOf(hit) } : {}
      },
    },
  })

  const backendIdOf = (node: unknown): number => {
    let id = nodeIds.get(node)
    if (id === undefined) {
      id = nextNode++
      nodeIds.set(node, id)
      nodes.set(id, node)
    }
    return id
  }

  const refElement = (page: FakePage, ref: string): Element => {
    const found = page.document.querySelector(`[data-ref="${ref}"]`)
    if (!found) throw new Error(`Unknown ref ${ref}; take a new snapshot.`)
    return found
  }

  const element = (id: number) => nodes.get(id) as HTMLInputElement
  const fire = (target: Element, type: string, page: FakePage) => {
    const EventClass = (page.window as unknown as { Event: typeof Event }).Event
    target.dispatchEvent(new EventClass(type, { bubbles: true }))
  }
  const pageOf = (id: number) => pages.get(id) as FakePage

  const pagesApi = {
    list: async () =>
      [...pages.values()].map((page) => ({ pageId: page.id, url: page.url })),
    getInfo: (id: number) => {
      const page = pages.get(id)
      return page ? { pageId: id, url: page.url, tabId: 100 + id } : undefined
    },
    getTabId: (id: number) => (pages.has(id) ? 100 + id : undefined),
    refresh: async (id: number) => pagesApi.getInfo(id),
    getSession: async (id: number) => {
      const page = pages.get(id)
      if (!page) throw new Error(`Unknown page ${id}`)
      return {
        session: protocolFor(page),
        sessionId: `s${id}`,
        targetId: `t${id}`,
        url: page.url,
      }
    },
    newPage: async (url: string) => {
      const page = blank()
      pages.set(page.id, page)
      if (url !== 'about:blank') load(page, url)
      return page.id
    },
    close: async (id: number) => {
      pages.delete(id)
      closed.push(id)
    },
  }

  const session = {
    pages: pagesApi,
    observe: (id: number) => ({
      lastRefs: new Map(),
      resolveRef: async (ref: string) => {
        const page = pageOf(id)
        return {
          session: protocolFor(page),
          backendNodeId: backendIdOf(refElement(page, ref)),
        }
      },
      diff: async () => ({ changed: false, text: '', added: 0, removed: 0 }),
    }),
    nav: (id: number) => ({
      goto: async (url: string) => {
        const page = pages.get(id)
        if (!page) throw new Error(`Unknown page ${id}`)
        const entry = site[url]
        if (typeof entry === 'object' && entry.download) {
          visits.push(url)
          return {
            complete: true,
            readyState: 'complete',
            url: page.url,
            download: true,
          }
        }
        const failed = load(page, url)
        return failed
          ? {
              complete: true,
              readyState: 'complete',
              url: page.url,
              failed,
            }
          : undefined
      },
    }),
    cdp: async (method: string, params?: Record<string, unknown>) => {
      cdpCalls.push({ method, params })
      if (method === 'Browser.createTabGroup')
        return { group: { groupId: 'group-1' } }
      return {}
    },
    input: (id: number) => ({
      fillBackendNode: async (node: number, value: string) => {
        const target = element(node)
        target.value = value
        fire(target, 'input', pageOf(id))
        fire(target, 'change', pageOf(id))
      },
      // linkedom has no default actions, so emulate what a real click does.
      checkBackendNode: async (node: number) => {
        const target = element(node)
        if (target.type === 'radio' && target.name) {
          for (const other of Array.from(
            target.ownerDocument.querySelectorAll(
              `input[type="radio"][name="${target.name}"]`,
            ),
          )) {
            ;(other as HTMLInputElement).checked = false
          }
        }
        target.checked = true
        fire(target, 'change', pageOf(id))
        return true
      },
      uncheckBackendNode: async (node: number) => {
        const target = element(node)
        target.checked = false
        fire(target, 'change', pageOf(id))
        return false
      },
      clickBackendNode: async (node: number) => {
        element(node).click()
        return undefined
      },
      click: async (ref: string) => {
        inputCalls.push({ method: 'click', args: [ref] })
        const target = refElement(pageOf(id), ref) as HTMLButtonElement
        if (target.disabled) return { reached: false }
        target.click()
        return { reached: true }
      },
      clickAt: async (x: number, y: number) => {
        inputCalls.push({ method: 'clickAt', args: [x, y] })
      },
      press: async (key: string) => {
        inputCalls.push({ method: 'press', args: [key] })
      },
      type: async (text: string) => {
        inputCalls.push({ method: 'type', args: [text] })
      },
      typeAt: async (x: number, y: number, text: string, clear = false) => {
        inputCalls.push({ method: 'typeAt', args: [x, y, text, clear] })
      },
      fill: async (ref: string, value: string) => {
        inputCalls.push({ method: 'fill', args: [ref, value] })
        const target = refElement(pageOf(id), ref) as HTMLInputElement
        target.value = value
        fire(target, 'input', pageOf(id))
        fire(target, 'change', pageOf(id))
      },
      focusedNode: async () => {
        const page = pageOf(id)
        const el = page.document.activeElement as Element | null
        if (
          !el ||
          el === page.document.body ||
          el === page.document.documentElement
        ) {
          return null
        }
        return {
          session: protocolFor(page),
          backendNodeId: backendIdOf(el),
        }
      },
      readFocusedField: async () => null,
    }),
  }

  return {
    session: session as unknown as BrowserSession,
    pages,
    visits,
    closed,
    cdpCalls,
    inputCalls,
    open(url: string) {
      const page = blank()
      pages.set(page.id, page)
      load(page, url)
      return page.id
    },
  }
}

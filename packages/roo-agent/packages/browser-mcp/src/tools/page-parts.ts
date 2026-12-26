import type { BrowserSession } from '@roo/browser-core/core/session'
import type { ProtocolApi } from '@roo/cdp-protocol/protocol-api'
import { isWebPage } from './framed-addresses'
import { pageUiOf } from './page-ui-notes'

/**
 * Which files on this computer a page shows besides its frames, for the page
 * gate: pictures, styles, scripts, fonts, sound and video.
 *
 *   page's resource tree -> what it uses now
 *   a listener of ours   -> what it has loaded since, however briefly: a
 *                           picture painted on a canvas leaves the tree
 *
 * Only a page that is no website can load files, and only in its own process:
 * the browser refuses them to sandboxed frames and data: addresses. So the
 * page's own session tells everything, and web pages cost nothing here.
 */

interface SessionEvents extends ProtocolApi {
  session(sessionId: string): ProtocolApi
  onSessionEvent(
    event: string,
    handler: (params: unknown, sessionId: string) => void,
  ): () => void
}

interface ResourceTree {
  resources: {
    url: string
    type: string
    failed?: boolean
    canceled?: boolean
    contentSize?: number
  }[]
  childFrames?: ResourceTree[]
}

interface Listener {
  /** What the document it shows now has loaded or is loading. */
  files(): string[]
  /** The document it shows now. */
  document: string
  /** Documents it has listened to from their first request on. */
  complete: Set<string>
  stop(): Promise<void>
}

/** By connection, because every call gets a session object of its own. */
const listeners = new WeakMap<object, Map<string, Promise<Listener>>>()

const FILE = /^file:/i

/** The browser's and its extensions' own pages cannot load files either. */
const BROWSER_PAGE = /^(?:chrome|chrome-extension|devtools):/i

/** Starts to keep track of `pageId`; before it opens a file, if possible. */
export async function followParts(
  browser: BrowserSession,
  pageId: number,
): Promise<Listener | undefined> {
  const connection = browser.protocol as SessionEvents | undefined
  const targetId = browser.pages.getInfo(pageId)?.targetId
  if (!connection?.onSessionEvent || !targetId) return undefined
  let pages = listeners.get(connection)
  if (!pages) {
    pages = new Map()
    listeners.set(connection, pages)
  }
  const existing = pages.get(targetId)
  if (existing) return await existing
  const all = pages
  const forget = () => {
    if (all.get(targetId) === listener) all.delete(targetId)
  }
  const listener = listen(connection, targetId, forget)
  all.set(targetId, listener)
  listener.catch(forget)
  return await listener
}

async function listen(
  connection: SessionEvents,
  targetId: string,
  forget: () => void,
): Promise<Listener> {
  const { sessionId } = await connection.Target.attachToTarget({
    targetId,
    flatten: true,
  })
  const session = connection.session(sessionId)
  /** By document, because the page can go back to an earlier one. */
  const loaded = new Map<string, Set<string>>()
  const waiting = new Map<string, { url: string; files: Set<string> }>()
  const of = (document: string) => {
    let files = loaded.get(document)
    if (!files) {
      files = new Set()
      loaded.set(document, files)
    }
    return files
  }
  const unsubscribe: (() => void)[] = []
  const on = <T>(event: string, handler: (params: T) => void) => {
    unsubscribe.push(
      connection.onSessionEvent(event, (params, from) => {
        if (from === sessionId) handler(params as T)
      }),
    )
  }
  const end = () => {
    for (const stop of unsubscribe.splice(0)) stop()
    forget()
  }
  const listener: Listener = {
    files: () => {
      const files = of(listener.document)
      const coming = [...waiting.values()].filter((it) => it.files === files)
      return [...files, ...coming.map(({ url }) => url)]
    },
    document: '',
    complete: new Set(),
    stop: async () => {
      end()
      await connection.Target.detachFromTarget({ sessionId }).catch(() => {})
    },
  }
  on<{ frame: { parentId?: string; loaderId: string; url: string } }>(
    'Page.frameNavigated',
    ({ frame }) => {
      if (frame.parentId) return
      // A website cannot load files, and its traffic is none of our business.
      if (isWebPage(frame.url)) {
        void listener.stop()
        return
      }
      listener.document = frame.loaderId
      listener.complete.add(frame.loaderId)
    },
  )
  // A file counts from its request on, unless nothing of it ever arrives.
  on<{ requestId: string; type?: string; request: { url: string } }>(
    'Network.requestWillBeSent',
    ({ requestId, type, request: { url } }) => {
      if (!FILE.test(url) || type === 'Document') return
      waiting.set(requestId, { url, files: of(listener.document) })
    },
  )
  on<{ requestId: string; type?: string; response: { url: string } }>(
    'Network.responseReceived',
    ({ requestId, type, response: { url } }) => {
      if (!FILE.test(url) || type === 'Document') return
      const { files = of(listener.document) } = waiting.get(requestId) ?? {}
      waiting.delete(requestId)
      files.add(url)
    },
  )
  on<{ requestId: string }>('Network.loadingFailed', ({ requestId }) => {
    waiting.delete(requestId)
  })
  unsubscribe.push(
    connection.Target.on('detachedFromTarget', (params) => {
      if (params.sessionId === sessionId) end()
    }),
  )
  await session.Page.enable()
  const { frame } = (await session.Page.getFrameTree()).frameTree
  listener.document ||= frame.loaderId
  await session.Network.enable({})
  return listener
}

/**
 * The files `pageId` shows or has shown; undefined when nobody can name them
 * all any more. Throws when the page does not answer.
 */
export async function shownFiles(
  browser: BrowserSession,
  pageId: number,
): Promise<string[] | undefined> {
  if (BROWSER_PAGE.test(browser.pages.getInfo(pageId)?.url ?? '')) return []
  // Without it, what the page uses right now still counts.
  const listener = await followParts(browser, pageId).catch(() => undefined)
  const { session } = await browser.pages.getSession(pageId, {
    allowUnresponsive: true,
  })
  if (
    listener &&
    !listener.complete.has(listener.document) &&
    openedByLocalPage(browser, pageId) &&
    (await hasCanvas(session))
  ) {
    return undefined
  }
  const { frameTree } = await session.Page.getResourceTree()
  const used = (tree: ResourceTree): string[] => [
    ...tree.resources
      .filter(({ type }) => type !== 'Document')
      // One that was refused is listed too, but nothing of it is there.
      .filter((it) => it.contentSize || !(it.failed || it.canceled))
      .map(({ url }) => url),
    ...(tree.childFrames ?? []).flatMap(used),
  ]
  const files = [
    ...(listener?.files() ?? []),
    ...used(frameTree as ResourceTree),
  ]
  return [...new Set(files.filter((url) => FILE.test(url)))]
}

/**
 * A window that a local page opened is there before anyone can listen to it.
 * The user's own tabs are too, but no agent decided what those paint.
 */
function openedByLocalPage(browser: BrowserSession, pageId: number): boolean {
  const targetId = browser.pages.getInfo(pageId)?.targetId
  const popup = pageUiOf(browser)
    ?.recentPopups?.()
    .find((record) => record.targetId === targetId)
  if (popup?.openerPageId === undefined) return false
  const opener = browser.pages.getInfo(popup.openerPageId)
  return !opener || !isWebPage(opener.url)
}

async function hasCanvas(session: ProtocolApi): Promise<boolean> {
  const { strings } = await session.DOMSnapshot.captureSnapshot({
    computedStyles: [],
  })
  return strings.includes('CANVAS')
}

/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

/**
 * Reads the visible text of a watched page.
 *
 * The primary path loads the URL in the user's real browser through the
 * server's CDP-backed BrowserSession (the same one the MCP browser tools use),
 * so pages behind a login are read with the user's cookies. It opens a
 * background tab, waits for the document to finish loading and its text to stop
 * changing, takes `innerText` of the body or of every element matching
 * `selector`, and always closes the tab again.
 *
 * When the browser cannot open that tab right now (disconnected, or no window
 * open) the page is not read at all: BrowserUnavailableError.
 *
 * Only a server running without a browser session uses a plain HTTP fetch and
 * converts the HTML to text with Bun's streaming HTMLRewriter. That path has no
 * cookies and runs no JavaScript, so it sees what a logged-out crawler would,
 * and its text must never be compared with text read in the browser.
 */

import type { PageSession } from '@roo/browser-core/core/pages'
import type { BrowserSession } from '@roo/browser-core/core/session'
import { tabOwnershipOf } from '@roo/browser-core/core/tab-ownership'
import { readPdfTextLayer } from '@roo/browser-mcp/documents/pdf'
import { watchTabDownloads } from '@roo/browser-mcp/tools/tab-downloads'
import { MAX_CONTENT_CHARS } from './text-diff'
import { isReservedWatchTarget } from './watch-input'

/**
 * Bytes of HTML read by the fetch fallback before the rest is ignored: a
 * payload bound so one huge page cannot exhaust memory. There is no time
 * bound; a slow page keeps loading and the watch runner reports it as still
 * loading (watch-runner.ts) instead of failing the check.
 */
const MAX_FETCH_BYTES = 4 * 1024 * 1024
/**
 * After the load event the page is read this often until its text has stopped
 * changing, because many pages fill in their content only then.
 */
const READ_EVERY_MS = 500
/** How long the text must stay the same when it is what the last check saw. */
const UNCHANGED_QUIET_MS = 3_000
/** Longer for any other text: it may be "Loading..." and not the content yet. */
const CHANGED_QUIET_MS = 8_000
/** A page that never stops changing (a clock) is read as it is by then. */
const MAX_SETTLE_MS = 30_000

/** A sign-in page a site sends to has no more text than this. */
const MAX_SIGN_IN_PAGE_CHARS = 2_500
/** Text a page may have besides its sign-in form and still be only that. */
const MAX_TEXT_AROUND_SIGN_IN_FORM = 400

export type PageTextSource = 'browser' | 'fetch'

export interface PageTextResult {
  text: string
  source: PageTextSource
}

export class SelectorNotFoundError extends Error {
  constructor(selector: string) {
    super(`The selector "${selector}" matched nothing on the page`)
    this.name = 'SelectorNotFoundError'
  }
}

/** The browser could not open a tab, which says nothing about the page. */
export class BrowserUnavailableError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'BrowserUnavailableError'
  }
}

export interface ReadPageTextOptions {
  url: string
  selector?: string | null
  browserSession?: BrowserSession | null
  fetchImpl?: typeof fetch
  /** Ends the read (the runner stopping); there is no timeout. */
  signal?: AbortSignal
  /** Whether a text is what the last check saw; such a page is done sooner. */
  isUnchanged?: (text: string) => boolean
  /** Whether a text is still mostly the page of the last check. */
  isSamePage?: (text: string) => boolean
  /** Injectable for tests. */
  sleep?: (ms: number) => Promise<unknown>
}

export async function readPageText(
  options: ReadPageTextOptions,
): Promise<PageTextResult> {
  const { browserSession, url, selector } = options
  if (browserSession) {
    const pageId = await openTab(browserSession)
    try {
      const text = await readInBrowser(browserSession, pageId, options)
      return { text, source: 'browser' }
    } finally {
      // The tab exists only for this read; leaving it would litter the
      // user's window with one tab per check.
      forgetWatchTab(browserSession, pageId)
      await browserSession.pages.close(pageId).catch(() => {})
    }
  }
  const text = await readWithFetch(
    url,
    selector,
    options.fetchImpl ?? fetch,
    options.signal,
  )
  return { text, source: 'fetch' }
}

async function openTab(browserSession: BrowserSession): Promise<number> {
  if (!browserSession.isConnected()) {
    throw new BrowserUnavailableError('The browser is not connected')
  }
  try {
    const windowId = await signedInWindowId(browserSession)
    if (windowId !== undefined) {
      const pageId = await browserSession.pages.newPage('about:blank', {
        background: true,
        windowId,
      })
      claimWatchTab(browserSession, pageId)
      return pageId
    }
  } catch (error) {
    throw new BrowserUnavailableError(
      'The browser could not open a tab to read the page',
      { cause: error },
    )
  }
  throw new BrowserUnavailableError(
    'No normal browser window is open to read the page in',
  )
}

function claimWatchTab(browserSession: BrowserSession, pageId: number): void {
  const tabId = browserSession.pages.getInfo(pageId)?.tabId
  if (typeof tabId === 'number') {
    tabOwnershipOf(browserSession).claim(tabId, { id: 'watch', label: 'watch' })
  }
}

function forgetWatchTab(browserSession: BrowserSession, pageId: number): void {
  const tabId = browserSession.pages.getInfo(pageId)?.tabId
  if (typeof tabId === 'number') tabOwnershipOf(browserSession).forget(tabId)
}

/**
 * The normal window used last, passing over private ones: their tabs do not
 * have the user's sign-ins. The browser gives only regular profiles a profile
 * id, and lists the window used last first.
 */
async function signedInWindowId(
  browserSession: BrowserSession,
): Promise<number | undefined> {
  const windows = await browserSession.windows.list()
  return windows.find(
    (window) => window.windowType === 'normal' && window.browserProfileId,
  )?.windowId
}

type PageReading =
  | { url: string; unloaded: true }
  | { url: string; status: number }
  | { url: string; missing: true }
  | { url: string; text: string; signedOut?: boolean }

async function readInBrowser(
  browserSession: BrowserSession,
  pageId: number,
  options: ReadPageTextOptions,
): Promise<string> {
  const { url, selector, signal, isUnchanged, sleep = Bun.sleep } = options
  const { session } = await browserSession.pages.getSession(pageId)
  const stopCancelling = await watchTabDownloads(browserSession, pageId)
  const pageUi = (browserSession as { pageUi?: BrowserSession['pageUi'] })
    .pageUi
  let answering: Promise<void> = Promise.resolve()
  let answeringDialog: unknown
  const answer = (dialog: { type?: string }) => {
    if (answeringDialog === dialog) return
    answeringDialog = dialog
    answering = answering.then(async () => {
      try {
        await session.Page.handleJavaScriptDialog({
          accept: dialog.type === 'alert' || dialog.type === 'beforeunload',
        })
      } catch {}
      pageUi?.clearDialog(pageId)
    })
  }
  const stopDialogs = pageUi?.onDialog
    ? pageUi.onDialog(pageId, answer)
    : () => {}
  try {
    // With the runner's signal, goto waits for document.readyState ===
    // 'complete' (or until the runner stops) instead of returning the half-read
    // page when a slow load passes the default wait.
    const load = await browserSession
      .nav(pageId)
      .goto(url, signal ? { signal } : undefined)
    refuseReservedPage(load?.url)
    if (load?.download) {
      return readWithFetch(url, selector, options.fetchImpl ?? fetch, signal)
    }
    if (load?.dialog) {
      const pending = pageUi?.pendingDialog?.(pageId)
      if (pending) answer(pending)
      else if (!pageUi?.onDialog) {
        await session.Page.handleJavaScriptDialog({ accept: false }).catch(
          () => {},
        )
      }
      await answering
    } else if (load?.complete === false && !load.failed) {
      throw new Error('The page is still loading')
    }
    let reading: PageReading | undefined
    let quietMs = 0
    let quietNeededMs = CHANGED_QUIET_MS
    for (
      let waitedMs = 0;
      waitedMs < MAX_SETTLE_MS && quietMs < quietNeededMs;
      waitedMs += READ_EVERY_MS
    ) {
      await sleep(READ_EVERY_MS)
      signal?.throwIfAborted()
      const next = await readOnce(session, url, selector)
      if (next && 'unloaded' in next) {
        throw new Error('The page could not be loaded')
      }
      refuseReservedPage(next?.url)
      quietMs = Bun.deepEquals(next, reading) ? quietMs + READ_EVERY_MS : 0
      quietNeededMs =
        next && 'text' in next && isUnchanged?.(next.text)
          ? UNCHANGED_QUIET_MS
          : CHANGED_QUIET_MS
      reading = next
    }
    if (!reading) throw new Error('Could not read the page')
    if ('status' in reading) throw httpStatusError(reading.status)
    if (
      'text' in reading &&
      reading.signedOut &&
      !options.isSamePage?.(reading.text)
    ) {
      throw new Error('You need to sign in again to see this page.')
    }
    if ('text' in reading) {
      if (!reading.text.trim()) {
        const pdf = await readPdfText(session, url, signal).catch(
          () => undefined,
        )
        if (pdf !== undefined) return pdf
      }
      return reading.text
    }
    if (selector) throw new SelectorNotFoundError(selector)
    throw new Error('The page has no body to read')
  } finally {
    stopDialogs()
    await stopCancelling(Boolean(signal?.aborted))
  }
}

function refuseReservedPage(url: string | undefined): void {
  if (url && isReservedWatchTarget(url)) {
    throw new Error(
      'The page redirected to Roo itself, which cannot be watched',
    )
  }
}

const MAX_PDF_BYTES = 25 * 1024 * 1024

function looksLikePdf(bytes: Uint8Array): boolean {
  return Buffer.from(bytes.subarray(0, 1024))
    .toString('latin1')
    .includes('%PDF-')
}

/** Text of a PDF the page shows in the browser's viewer, which has no DOM text. */
async function readPdfText(
  session: PageSession['session'],
  url: string,
  signal?: AbortSignal,
): Promise<string | undefined> {
  const expression = `(async () => {
    try {
      const response = await fetch(${JSON.stringify(url)}, { credentials: 'include' })
      if (!response.ok) return null
      const declared = Number(response.headers.get('content-length') || 0)
      if (declared > ${MAX_PDF_BYTES}) return null
      const bytes = new Uint8Array(await response.arrayBuffer())
      if (bytes.length > ${MAX_PDF_BYTES}) return null
      let binary = ''
      for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000))
      return btoa(binary)
    } catch { return null }
  })()`
  const result = await session.Runtime.evaluate({
    expression,
    returnByValue: true,
    awaitPromise: true,
  }).catch(() => undefined)
  const base64 = result?.result?.value
  if (typeof base64 !== 'string' || !base64) return undefined
  const bytes = new Uint8Array(Buffer.from(base64, 'base64'))
  if (!looksLikePdf(bytes)) return undefined
  signal?.throwIfAborted()
  const layer = await readPdfTextLayer(bytes, { maxStampedScans: 0, signal })
  return layer.pages.filter(Boolean).join('\n\n')
}

/** What the tab shows now; undefined while it moves on to another document. */
async function readOnce(
  session: PageSession['session'],
  watchedUrl: string,
  selector: string | null | undefined,
): Promise<PageReading | undefined> {
  // An unreachable site leaves the tab on Chrome's error page, and one that has
  // not answered yet leaves it on about:blank. Neither is the page's text, so
  // recording it would report a change now and another once the site is back.
  // The same goes for the error page a site sends with an HTTP error status.
  const expression = `(() => {
    const url = location.href;
    if (/^(chrome-error:|about:blank$)/.test(url)) return { url, unloaded: true };
    const status = performance.getEntriesByType('navigation')[0]?.responseStatus;
    if (status >= 400) return { url, status };
    const selector = ${JSON.stringify(selector ?? null)};
    const canQuery = (scope) => Boolean(scope && typeof scope.querySelectorAll === 'function');
    const all = (sel) => { try { return canQuery(document) ? Array.from(document.querySelectorAll(sel)) : []; } catch { return []; } };
    const visibleControl = (el) => {
      try {
        const rects = typeof el.getClientRects === 'function' ? el.getClientRects() : [];
        if (!rects || !rects.length) return false;
        const style = typeof getComputedStyle === 'function' ? getComputedStyle(el) : null;
        return !style || (style.visibility !== 'hidden' && style.display !== 'none');
      } catch { return false; }
    };
    const setsNewPassword = (el) => {
      let form = null;
      try { form = typeof el.closest === 'function' ? el.closest('form') : null; } catch {}
      if (form && canQuery(form)) {
        try {
          const visiblePasswords = Array.from(form.querySelectorAll('input[type="password"]')).filter(visibleControl);
          if (visiblePasswords.length > 1) return true;
        } catch {}
      }
      let label = null;
      try { label = typeof el.closest === 'function' ? el.closest('label') : null; } catch {}
      if (!label && el.id) {
        try { label = all('label').find((item) => item.getAttribute('for') === el.id) || null; } catch {}
      }
      const names = ['autocomplete', 'placeholder', 'aria-label', 'name', 'id'].map((name) =>
        typeof el.getAttribute === 'function' ? el.getAttribute(name) || '' : '',
      );
      return /new|change|confirm|repeat/i.test([...names, label ? label.textContent : ''].join(' '));
    };
    const wholeText = (() => {
      try {
        const body = document.body;
        return body ? (body.innerText ?? body.textContent ?? '') : (document.documentElement ? document.documentElement.textContent ?? '' : '');
      } catch { return ''; }
    })();
    const isSignInUrl = (address) => /^https?:\\/\\/[^/?#]+\\/(login|signin|sign-in|log-in)(\\/|\\?|#|$)/i.test(address)
      || /^https?:\\/\\/[^/?#]+\\/(authwall|i\\/flow\\/login|accounts\\/login|uas\\/login|checkpoint\\/lg)(\\/|\\?|#|$)/i.test(address)
      || /^https?:\\/\\/(accounts\\.google\\.com|login\\.microsoftonline\\.com|login\\.live\\.com|appleid\\.apple\\.com)(\\/|$)/i.test(address);
    const pathOf = (address) => address.replace(/[?#].*$/, '');
    // A sign-in word as the last step of the path, or the one before it: an
    // article about logins has it inside its title. Other pages can end in the
    // word too, so it counts only if the site sent the watch there.
    const endsInSignIn = (address) => /\\/(log[-_]?[io]n|sign[-_]?[io]n|anmelden|anmeldung|einloggen|connexion|se-connecter|iniciar-sesion|accedi|entrar|inloggen)(\\.[a-z]{2,5})?(\\/[a-z_]+)?\\/?$/i.test(pathOf(address));
    const samePage = (a, b) => pathOf(a).replace(/\\/$/, '') === pathOf(b).replace(/\\/$/, '');
    const passwords = all('input[type="password"]').filter(visibleControl).filter((el) => !setsNewPassword(el));
    const formText = (el) => {
      try { return el.closest('form')?.innerText ?? ''; } catch { return ''; }
    };
    // Many pages have a sign-in link, or a sign-in box next to their content.
    // Only being sent to a sign-in address, or a page that is little more than
    // the form, means signed out. Watching a sign-in page itself is fine.
    const watched = ${JSON.stringify(watchedUrl)};
    const watchedSignIn = isSignInUrl(watched);
    const sentToSignIn = !watchedSignIn
      && (isSignInUrl(url) || (!samePage(watched, url) && !endsInSignIn(watched) && endsInSignIn(url)))
      && (passwords.length > 0 || wholeText.length <= ${MAX_SIGN_IN_PAGE_CHARS});
    const onlyForm = watchedSignIn ? [] : passwords.filter((el) =>
      wholeText.length - formText(el).length <= ${MAX_TEXT_AROUND_SIGN_IN_FORM});
    const signedOut = sentToSignIn || onlyForm.length > 0;
    const shadowText = (root) => {
      const parts = [];
      for (const node of root.childNodes ? Array.from(root.childNodes) : []) {
        if (node.nodeType === 3) { parts.push(node.textContent || ''); continue; }
        if (node.nodeType !== 1) continue;
        const tag = String(node.tagName || '').toLowerCase();
        if (/^(script|style|noscript|template|svg)$/.test(tag)) continue;
        if (node.shadowRoot) parts.push(shadowText(node.shadowRoot));
        else parts.push(node.innerText ?? node.textContent ?? '');
      }
      return parts.join(' ');
    };
    const shadowRoots = [];
    const gatherRoots = (scope) => {
      if (!canQuery(scope)) return;
      for (const el of scope.querySelectorAll('*')) {
        if (el.shadowRoot) {
          shadowRoots.push(el.shadowRoot);
          gatherRoots(el.shadowRoot);
        }
      }
    };
    if (selector) {
      const documents = [document];
      for (let i = 0; i < documents.length; i++) {
        const doc = documents[i];
        if (!canQuery(doc)) continue;
        let frames = [];
        try { frames = Array.from(doc.querySelectorAll('iframe, frame')); } catch {}
        for (const frame of frames) {
          let child = null;
          try { child = frame.contentDocument; } catch {}
          if (child && !documents.includes(child)) documents.push(child);
        }
      }
      for (const doc of documents) gatherRoots(doc);
      const found = [];
      for (const root of [...documents, ...shadowRoots]) {
        if (!canQuery(root)) continue;
        for (const el of root.querySelectorAll(selector)) {
          if (!found.includes(el)) found.push(el);
        }
      }
      if (found.length === 0) return { url, missing: true };
      const text = found.map((node) => {
        if (node.shadowRoot) return shadowText(node.shadowRoot);
        const own = node.innerText ?? node.textContent ?? '';
        if (!canQuery(node)) return own;
        const extra = [];
        for (const el of node.querySelectorAll('*')) {
          if (el.shadowRoot) extra.push(shadowText(el.shadowRoot));
        }
        return [own, ...extra].filter(Boolean).join('\\n\\n');
      }).join('\\n\\n');
      // Found on a page with a sign-in box: the content is there, unless the
      // box itself is all the selector matched.
      const holdsForm = found.some((node) => typeof node.contains === 'function' && onlyForm.some((el) => node.contains(el)));
      const lost = sentToSignIn || holdsForm;
      return { url, text: text.slice(0, ${MAX_CONTENT_CHARS * 2}), ...(lost && { signedOut: true }) };
    }
    // The whole page is its own text only: frames often hold ads, and their
    // text would also differ from what earlier versions stored for the watch.
    if (!document.body) return { url, missing: true };
    const base = document.body.innerText ?? document.body.textContent ?? '';
    const extra = [];
    if (canQuery(document)) {
      for (const el of document.querySelectorAll('*')) {
        if (el.shadowRoot) extra.push(shadowText(el.shadowRoot));
      }
    }
    return { url, text: [base, ...extra].filter(Boolean).join('\\n\\n').slice(0, ${MAX_CONTENT_CHARS * 2}), ...(signedOut && { signedOut: true }) };
  })()`
  const result = await session.Runtime.evaluate({
    expression,
    returnByValue: true,
  }).catch((error: unknown) => {
    if (/context|navigated/i.test(String(error))) return undefined
    throw error
  })
  if (result?.exceptionDetails) {
    throw new Error(
      result.exceptionDetails.exception?.description ??
        result.exceptionDetails.text ??
        'Could not read the page',
    )
  }
  return result?.result?.value as PageReading | undefined
}

function httpStatusError(status: number): Error {
  return new Error(`The page answered HTTP ${status}`)
}

async function readWithFetch(
  url: string,
  selector: string | null | undefined,
  fetchImpl: typeof fetch,
  signal: AbortSignal | undefined,
): Promise<string> {
  const response = await fetchImpl(url, {
    redirect: 'follow',
    ...(signal && { signal }),
    headers: { accept: 'text/html,application/xhtml+xml,text/plain;q=0.9' },
  })
  if (response.url && isReservedWatchTarget(response.url)) {
    throw new Error(
      'The page redirected to Roo itself, which cannot be watched',
    )
  }
  if (!response.ok) {
    throw httpStatusError(response.status)
  }
  const body = await readBounded(response, MAX_FETCH_BYTES)
  const contentType = response.headers.get('content-type') ?? ''
  if (!contentType.includes('html') && !contentType.includes('xml')) {
    if (selector) throw new SelectorNotFoundError(selector)
    return body
  }
  return htmlToText(body, selector)
}

async function readBounded(response: Response, maxBytes: number) {
  if (!response.body) return ''
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  while (total < maxBytes) {
    const { done, value } = await reader.read()
    if (done) break
    chunks.push(value)
    total += value.byteLength
  }
  await reader.cancel().catch(() => {})
  const bytes = new Uint8Array(Math.min(total, maxBytes))
  let offset = 0
  for (const chunk of chunks) {
    const room = bytes.length - offset
    if (room <= 0) break
    bytes.set(chunk.subarray(0, room), offset)
    offset += Math.min(room, chunk.byteLength)
  }
  return new TextDecoder().decode(bytes)
}

const SKIPPED_TAGS = 'script, style, noscript, template, svg, head'
const BLOCK_TAGS =
  'address, article, aside, blockquote, br, dd, div, dl, dt, fieldset, figcaption, figure, footer, form, h1, h2, h3, h4, h5, h6, header, hr, li, main, nav, ol, p, pre, section, table, td, th, tr, ul'

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
}

function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, entity) => {
    const lower = String(entity).toLowerCase()
    if (lower.startsWith('#x')) {
      const code = Number.parseInt(lower.slice(2), 16)
      return Number.isFinite(code) ? String.fromCodePoint(code) : match
    }
    if (lower.startsWith('#')) {
      const code = Number.parseInt(lower.slice(1), 10)
      return Number.isFinite(code) ? String.fromCodePoint(code) : match
    }
    return NAMED_ENTITIES[lower] ?? match
  })
}

/**
 * Visible text of an HTML document, or of the elements matching `selector`,
 * with block elements on their own lines. Script, style and similar content is
 * skipped. Throws SelectorNotFoundError when a selector matches nothing.
 */
export async function htmlToText(
  html: string,
  selector?: string | null,
): Promise<string> {
  const parts: string[] = []
  let skipDepth = 0
  let matched = 0
  const rewriter = new HTMLRewriter()
    .on(SKIPPED_TAGS, {
      element(element) {
        skipDepth++
        element.onEndTag(() => {
          skipDepth--
        })
      },
    })
    .on(BLOCK_TAGS, {
      element() {
        parts.push('\n')
      },
    })
    .on(selector || 'body', {
      element(element) {
        matched++
        if (selector) {
          parts.push('\n')
          element.onEndTag(() => {
            parts.push('\n')
          })
        }
      },
      text(chunk) {
        if (skipDepth === 0) parts.push(chunk.text)
      },
    })
  await rewriter.transform(new Response(html)).text()
  if (selector && matched === 0) throw new SelectorNotFoundError(selector)
  if (!selector && matched === 0) {
    // A fragment without <body>: fall back to every text node.
    return decodeEntities(html.replace(/<[^>]*>/g, ' '))
  }
  return decodeEntities(parts.join(''))
}

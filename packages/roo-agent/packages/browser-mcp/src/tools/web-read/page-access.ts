import type { ProtocolApi } from '@roo/cdp-protocol/protocol-api'
import { abortableDelay } from '../framework'

/**
 * I/O bounds for reading page state (not agent-work timeouts). LOAD_RETURN_MS
 * is when a read stops waiting for `load` and reads what is there, reporting
 * the page as still loading; the browser keeps loading it. SETTLE_WAIT_MS
 * caps the extra wait for SPA text to stop growing after load, since a live
 * feed never stops growing; the read then proceeds with the current text.
 */
export const PAGE_ACCESS_LIMITS = {
  HTML_MAX_CHARS: 15_000_000,
  FETCH_MAX_CHARS: 5_000_000,
  LOAD_RETURN_MS: 20_000,
  SETTLE_WAIT_MS: 8_000,
  SETTLE_POLL_MS: 500,
} as const

/** Load state when waitForSettle returned. */
export interface SettleState {
  complete: boolean
  readyState: string
}

export async function evaluateValue<T>(
  session: ProtocolApi,
  expression: string,
): Promise<T> {
  const result = await session.Runtime.evaluate({
    expression,
    returnByValue: true,
    awaitPromise: true,
  })
  if (result.exceptionDetails) {
    throw new Error(
      result.exceptionDetails.exception?.description ??
        result.exceptionDetails.text,
    )
  }
  return result.result?.value as T
}

/**
 * Waits for the document to finish loading and its visible text to stop
 * growing (single-page apps render after `load`). A page still loading at
 * LOAD_RETURN_MS is read as it stands and reported as `complete: false`, so
 * the caller can say so instead of presenting partial content as final.
 */
export async function waitForSettle(
  session: ProtocolApi,
  signal?: AbortSignal,
): Promise<SettleState> {
  const loadReturnAt = Date.now() + PAGE_ACCESS_LIMITS.LOAD_RETURN_MS
  let readyState = 'unknown'
  for (;;) {
    readyState = await evaluateValue<string>(
      session,
      'document.readyState',
    ).catch(() => 'loading')
    if (readyState === 'complete' || Date.now() >= loadReturnAt) break
    await abortableDelay(200, signal)
  }
  const settleDeadline = Date.now() + PAGE_ACCESS_LIMITS.SETTLE_WAIT_MS
  let previous = -1
  let stableRounds = 0
  while (Date.now() < settleDeadline) {
    const length = await evaluateValue<number>(
      session,
      '(document.body ? document.body.innerText.length : 0)',
    ).catch(() => 0)
    if (length > 0 && length === previous) {
      stableRounds++
      if (stableRounds >= 2) break
    } else {
      stableRounds = 0
    }
    previous = length
    await abortableDelay(PAGE_ACCESS_LIMITS.SETTLE_POLL_MS, signal)
  }
  return { complete: readyState === 'complete', readyState }
}

/** The live DOM serialized without executable scripts and styles, open shadow roots included. */
export async function getPageHtml(session: ProtocolApi): Promise<string> {
  return evaluateValue<string>(
    session,
    `(() => {
      const cloneComposed = (node) => {
        if (node.nodeType === 3) return document.createTextNode(node.nodeValue || '');
        if (node.nodeType !== 1) return node.cloneNode(true);
        const copy = node.cloneNode(false);
        let children;
        if (node.tagName === 'SLOT' && node.assignedNodes) {
          const assigned = node.assignedNodes({ flatten: true });
          children = assigned.length ? assigned : Array.from(node.childNodes);
        } else if (node.shadowRoot) {
          children = Array.from(node.shadowRoot.childNodes);
        } else {
          children = Array.from(node.childNodes);
        }
        for (const child of children) copy.appendChild(cloneComposed(child));
        return copy;
      };
      const html = document.documentElement ? cloneComposed(document.documentElement).outerHTML : '';
      return html
        .replace(/<script\\b(?![^>]*application\\/ld\\+json)[^>]*>[\\s\\S]*?<\\/script>/gi, '')
        .replace(/<style\\b[^>]*>[\\s\\S]*?<\\/style>/gi, '')
        .slice(0, ${PAGE_ACCESS_LIMITS.HTML_MAX_CHARS});
    })()`,
  )
}

export interface PageFetchResult {
  ok: boolean
  status: number
  contentType: string
  text: string
  truncated: boolean
  error?: string
}

/**
 * fetch() from inside the page, so same-origin endpoints see the user's
 * session exactly as the site itself would. Nothing leaves the browser.
 */
export async function pageFetch(
  session: ProtocolApi,
  url: string,
  init: {
    credentials?: 'include' | 'omit' | 'same-origin'
    method?: 'GET' | 'POST'
    headers?: Record<string, string>
    body?: string
  } = {},
): Promise<PageFetchResult> {
  const options = JSON.stringify({
    credentials: init.credentials ?? 'include',
    method: init.method ?? 'GET',
    headers: init.headers ?? {},
    ...(init.body !== undefined && { body: init.body }),
  })
  return evaluateValue<PageFetchResult>(
    session,
    `(async () => {
      try {
        const response = await fetch(${JSON.stringify(url)}, ${options});
        const contentType = response.headers.get('content-type') || '';
        const bytes = new Uint8Array(await response.arrayBuffer());
        let label = (/charset\\s*=\\s*["']?([^;"'\\s]+)/i.exec(contentType) || [])[1];
        if (!label) {
          let head = '';
          for (let i = 0; i < bytes.length && i < 256; i++) head += String.fromCharCode(bytes[i]);
          const xml = /<\\?xml[^>]*\\bencoding\\s*=\\s*["']([^"']+)["']/i.exec(head);
          if (xml) label = xml[1];
        }
        let text;
        if (label && !/^utf-?8$/i.test(label)) {
          try { text = new TextDecoder(label).decode(bytes); }
          catch (error) { text = new TextDecoder().decode(bytes); }
        } else {
          text = new TextDecoder().decode(bytes);
        }
        return {
          ok: response.ok,
          status: response.status,
          contentType,
          text: text.slice(0, ${PAGE_ACCESS_LIMITS.FETCH_MAX_CHARS}),
          truncated: text.length > ${PAGE_ACCESS_LIMITS.FETCH_MAX_CHARS},
        };
      } catch (error) {
        return { ok: false, status: 0, contentType: '', text: '', truncated: false, error: String(error && error.message || error) };
      }
    })()`,
  )
}

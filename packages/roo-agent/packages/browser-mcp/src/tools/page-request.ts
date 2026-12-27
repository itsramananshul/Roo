import { STATUS_CODES } from 'node:http'
import type { ProtocolApi } from '@roo/cdp-protocol/protocol-api'

/**
 * An HTTP request made by the page itself (`fetch` in the page's main world,
 * `credentials: 'include'`), so it carries the user's cookies and passes the
 * site's own same-origin rules exactly like the site's scripts do. Used by
 * request replay (network_route) and site API adapters (site_api).
 */

export const PAGE_REQUEST_LIMITS = {
  /** Response text kept from one request. */
  RESPONSE_MAX_CHARS: 2_000_000,
  /** Request body accepted from the model. */
  BODY_MAX_CHARS: 1_000_000,
} as const

/** Header names a page script may not set (the browser would drop them). */
const FORBIDDEN_REQUEST_HEADERS = new Set([
  'accept-charset',
  'accept-encoding',
  'access-control-request-headers',
  'access-control-request-method',
  'connection',
  'content-length',
  'cookie',
  'cookie2',
  'date',
  'dnt',
  'expect',
  'host',
  'keep-alive',
  'origin',
  'referer',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'user-agent',
  'via',
  'authorization',
  'proxy-authorization',
])

export interface PageRequestInit {
  method?: string
  headers?: Record<string, string>
  body?: string
}

export interface PageRequestResult {
  ok: boolean
  status: number
  statusText: string
  contentType: string
  url: string
  text: string
  truncated: boolean
  error?: string
}

/**
 * Drops headers the page cannot (or must not) set: hop-by-hop and
 * browser-controlled names, `sec-`/`proxy-` prefixed ones, HTTP/2 pseudo
 * headers and redacted credential values. The browser adds the user's
 * cookies itself.
 */
export function replayableHeaders(
  headers: Record<string, string> | undefined,
): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [name, value] of Object.entries(headers ?? {})) {
    const lower = name.toLowerCase()
    if (FORBIDDEN_REQUEST_HEADERS.has(lower)) continue
    if (lower.startsWith(':')) continue
    if (lower.startsWith('sec-') || lower.startsWith('proxy-')) continue
    if (value === '[redacted]') continue
    out[name] = value
  }
  return out
}

export async function pageRequest(
  session: Pick<ProtocolApi, 'Runtime'>,
  url: string,
  init: PageRequestInit = {},
): Promise<PageRequestResult> {
  const method = (init.method ?? 'GET').toUpperCase()
  const options = {
    method,
    credentials: 'include',
    headers: replayableHeaders(init.headers),
    ...(init.body !== undefined &&
      method !== 'GET' &&
      method !== 'HEAD' && { body: init.body }),
  }
  const expression = `(async () => {
    try {
      const response = await fetch(${JSON.stringify(url)}, ${JSON.stringify(options)});
      const contentType = response.headers.get('content-type') || '';
      let text = '';
      let truncated = false;
      if (contentType.toLowerCase().includes('text/event-stream') && response.body) {
        // An event stream may stay open forever, so keep what arrives and stop
        // reading once the stream goes quiet instead of waiting for its end.
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let received = '';
        const nextChunk = () => Promise.race([
          reader.read(),
          new Promise((resolve) => setTimeout(() => resolve(null), 50)),
        ]);
        try {
          const first = await nextChunk();
          if (first && !first.done) {
            if (first.value) received += decoder.decode(first.value, { stream: true });
            while (received.length <= ${PAGE_REQUEST_LIMITS.RESPONSE_MAX_CHARS}) {
              const next = await nextChunk();
              if (!next || next.done) break;
              if (next.value) received += decoder.decode(next.value, { stream: true });
            }
          }
        } finally {
          reader.cancel().catch(() => {});
        }
        truncated = received.length > ${PAGE_REQUEST_LIMITS.RESPONSE_MAX_CHARS};
        text = truncated ? received.slice(0, ${PAGE_REQUEST_LIMITS.RESPONSE_MAX_CHARS}) : received;
      } else {
        const whole = await response.text();
        truncated = whole.length > ${PAGE_REQUEST_LIMITS.RESPONSE_MAX_CHARS};
        text = truncated ? whole.slice(0, ${PAGE_REQUEST_LIMITS.RESPONSE_MAX_CHARS}) : whole;
      }
      return {
        ok: response.ok,
        status: response.status,
        statusText: response.statusText,
        url: response.url,
        contentType,
        text,
        truncated,
      };
    } catch (error) {
      return { ok: false, status: 0, statusText: '', url: ${JSON.stringify(url)}, contentType: '', text: '', truncated: false, error: String((error && error.message) || error) };
    }
  })()`
  const result = await session.Runtime.evaluate({
    expression,
    awaitPromise: true,
    returnByValue: true,
  })
  if (result.exceptionDetails) {
    return {
      ok: false,
      status: 0,
      statusText: '',
      url,
      contentType: '',
      text: '',
      truncated: false,
      error: result.exceptionDetails.text ?? 'request failed in the page',
    }
  }
  const answer = result.result.value as PageRequestResult
  // The page may have replaced fetch, so even the number is its word.
  return { ...answer, status: Number(answer.status) || 0 }
}

/**
 * The status in Roo's own words. The site writes the status text itself, so
 * that may only be shown as page content (see responseContent).
 */
export function statusLabel(status: number): string {
  const phrase = STATUS_CODES[status]
  return phrase ? `${status} ${phrase}` : String(status)
}

/**
 * The response the way the site gave it, to be fenced with wrapUntrusted: its
 * content type and its own status text when that is not the usual one, then
 * the body.
 */
export function responseContent(
  response: PageRequestResult,
  body = response.text,
): string {
  const said = [
    response.statusText &&
      response.statusText !== STATUS_CODES[response.status] &&
      `Status text: ${response.statusText}`,
    response.contentType && `Content-Type: ${response.contentType}`,
  ].filter(Boolean)
  return said.length ? `${said.join('\n')}\n\n${body}` : body
}

/** Origin of a URL, or null when it does not parse. */
export function originOf(url: string): string | null {
  try {
    return new URL(url).origin
  } catch {
    return null
  }
}

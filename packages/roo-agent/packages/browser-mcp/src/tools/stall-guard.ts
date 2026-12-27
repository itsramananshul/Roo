/**
 * Server-side fetches (a file downloaded without the browser session, a
 * public API read) had nothing to end them when the server went silent: a
 * response whose headers never came, or a body that stopped mid-way, held the
 * tool until the user pressed Stop. This ends such a fetch once no data has
 * arrived for `idleMs`, with an error that says so. A slow transfer that keeps
 * receiving data is never cut off.
 */

export const FETCH_STALL_MS = 60_000
/** Overridable in tests only. */
export const fetchStallTiming = { idleMs: FETCH_STALL_MS }

export class FetchStalledError extends Error {
  constructor(url: string, idleMs: number) {
    let host = url
    try {
      host = new URL(url).host
    } catch {}
    super(
      `${host} stopped sending data (nothing arrived for ${Math.round(idleMs / 1000)} s); try again later or use another source.`,
    )
    this.name = 'FetchStalledError'
  }
}

export interface StallWatch {
  /** Aborts when the caller's signal does, or once the transfer goes idle. */
  readonly signal: AbortSignal
  /** Data arrived: restart the idle clock. */
  touch(): void
  /** The stall error when the watch fired, else `error` unchanged. */
  explain(error: unknown): unknown
  dispose(): void
}

export function stallWatch(url: string, signal?: AbortSignal): StallWatch {
  const controller = new AbortController()
  const idleMs = fetchStallTiming.idleMs
  let timer: ReturnType<typeof setTimeout> | undefined
  const stalled = new FetchStalledError(url, idleMs)
  const follow = () => controller.abort(signal?.reason)
  const touch = () => {
    clearTimeout(timer)
    timer = setTimeout(() => controller.abort(stalled), idleMs)
  }
  if (signal?.aborted) follow()
  else signal?.addEventListener('abort', follow, { once: true })
  touch()
  return {
    signal: controller.signal,
    touch,
    explain: (error) =>
      controller.signal.reason === stalled && !signal?.aborted
        ? stalled
        : error,
    dispose: () => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', follow)
    },
  }
}

/**
 * fetch() that fails with FetchStalledError when headers do not arrive in
 * time. Read the body with readBody/readText (which keep the watch alive per
 * chunk), then dispose the watch.
 */
export async function guardedFetch(
  url: string,
  init: RequestInit = {},
  signal?: AbortSignal,
): Promise<{ response: Response; watch: StallWatch }> {
  const watch = stallWatch(url, signal)
  try {
    const response = await fetch(url, { ...init, signal: watch.signal })
    watch.touch()
    return { response, watch }
  } catch (error) {
    watch.dispose()
    throw watch.explain(error)
  }
}

/**
 * Reads the body chunk by chunk, restarting the idle clock on each one.
 * Returns undefined as soon as it grows past `maxBytes` (when given).
 */
export async function readBody(
  response: Response,
  watch: StallWatch,
  maxBytes = Number.POSITIVE_INFINITY,
  onChunk?: (chunk: Uint8Array) => Promise<void> | void,
): Promise<Uint8Array | undefined> {
  if (!response.body) return new Uint8Array(await response.arrayBuffer())
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      watch.touch()
      size += value.byteLength
      if (size > maxBytes) {
        await reader.cancel().catch(() => {})
        return undefined
      }
      if (onChunk) await onChunk(value)
      else chunks.push(value)
    }
  } catch (error) {
    await reader.cancel().catch(() => {})
    throw watch.explain(error)
  }
  const bytes = new Uint8Array(onChunk ? 0 : size)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  return bytes
}

const CHARSET_PARAM = /\bcharset\s*=\s*["']?([^\s;"']+)/i
const XML_ENCODING = /<\?xml[^>]*\bencoding\s*=\s*["']([^"']+)["']/i
const META_CHARSET = /<meta[^>]*\bcharset\s*=\s*["']?([^\s"'>;]+)/i

/** Charset from the content type header, else the XML or meta declaration of the bytes. */
function bodyCharset(
  bytes: Uint8Array,
  contentType: string,
): string | undefined {
  const header = CHARSET_PARAM.exec(contentType)?.[1]
  if (header) return header
  if (!bytes.length) return undefined
  const head = new TextDecoder('latin1').decode(bytes.subarray(0, 1024))
  return XML_ENCODING.exec(head)?.[1] ?? META_CHARSET.exec(head)?.[1]
}

/** Decodes a response body with its declared charset (UTF-8 when none). */
export function decodeText(bytes: Uint8Array, contentType = ''): string {
  const label = bodyCharset(bytes, contentType)
  if (!label || /^utf-?8$/i.test(label)) return new TextDecoder().decode(bytes)
  try {
    return new TextDecoder(label).decode(bytes)
  } catch {
    return new TextDecoder().decode(bytes)
  }
}

/** The whole body as text, with the idle guard. */
export async function readText(
  response: Response,
  watch: StallWatch,
): Promise<string> {
  const bytes = (await readBody(response, watch)) ?? new Uint8Array()
  return decodeText(bytes, response.headers.get('content-type') ?? '')
}

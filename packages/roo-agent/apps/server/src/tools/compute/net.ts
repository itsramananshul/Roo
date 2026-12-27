/**
 * Outbound HTTP for the compute tools' public lookups (PubChem, doi.org,
 * Crossref, Open Library, citation pages).
 *
 * Requests carry a generic User-Agent and nothing that identifies the user:
 * no email (Crossref's "polite pool" asks for one; we do without it), no
 * cookies, no referrer. Fetching a user-supplied URL goes through
 * fetchPublicUrl, which refuses loopback, private and link-local addresses
 * (including after redirects) so a page cannot point Roo at the local
 * server or the user's network.
 */

import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'

export const LOOKUP_USER_AGENT = 'Roo/1.0 (+compute tools)'
const LOOKUP_TIMEOUT_MS = 20_000
const MAX_REDIRECTS = 5
const MAX_BODY_BYTES = 3 * 1024 * 1024

export class LookupError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message)
  }
}

function withTimeout(signal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(LOOKUP_TIMEOUT_MS)
  return signal ? AbortSignal.any([signal, timeout]) : timeout
}

async function readBody(response: Response): Promise<string> {
  const reader = response.body?.getReader()
  if (!reader) return ''
  const chunks: Uint8Array[] = []
  let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.length
    if (size > MAX_BODY_BYTES) {
      await reader.cancel()
      break
    }
    chunks.push(value)
  }
  return Buffer.concat(chunks).toString('utf-8')
}

/** GET a known public API; returns status and body. */
export async function fetchText(
  url: string,
  options: { accept?: string; signal?: AbortSignal } = {},
): Promise<{ status: number; body: string; contentType: string; url: string }> {
  let response: Response
  try {
    response = await fetch(url, {
      headers: {
        'User-Agent': LOOKUP_USER_AGENT,
        Accept: options.accept ?? 'application/json',
      },
      redirect: 'follow',
      signal: withTimeout(options.signal),
    })
  } catch (error) {
    throw new LookupError(
      `Could not reach ${new URL(url).host}: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
  return {
    status: response.status,
    body: await readBody(response),
    contentType: response.headers.get('content-type') ?? '',
    url: response.url || url,
  }
}

export async function fetchJson<T>(
  url: string,
  options: { accept?: string; signal?: AbortSignal } = {},
): Promise<T> {
  const result = await fetchText(url, options)
  if (result.status === 404) throw new LookupError('Not found.', 404)
  if (result.status < 200 || result.status >= 300) {
    throw new LookupError(
      `${new URL(url).host} answered HTTP ${result.status}.`,
      result.status,
    )
  }
  try {
    return JSON.parse(result.body) as T
  } catch {
    throw new LookupError(`${new URL(url).host} did not return JSON.`)
  }
}

/** True for addresses a public lookup must never reach. */
export function isPrivateAddress(address: string): boolean {
  const ip = address.toLowerCase().replace(/^\[|\]$/g, '')
  if (isIP(ip) === 4) {
    const [a, b] = ip.split('.').map(Number)
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 198 && (b === 18 || b === 19)) ||
      a >= 224
    )
  }
  if (isIP(ip) === 6) {
    if (ip === '::' || ip === '::1') return true
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(ip)
    if (mapped) return isPrivateAddress(mapped[1])
    return /^(fc|fd|fe8|fe9|fea|feb|ff)/.test(ip)
  }
  return true
}

async function assertPublicHost(url: URL): Promise<void> {
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new LookupError('Only http and https URLs can be looked up.')
  }
  const host = url.hostname.replace(/^\[|\]$/g, '')
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local')
  ) {
    throw new LookupError('Local addresses cannot be looked up.')
  }
  const addresses = isIP(host)
    ? [{ address: host }]
    : await lookup(host, { all: true }).catch(() => {
        throw new LookupError(`Could not resolve ${host}.`)
      })
  if (addresses.some((entry) => isPrivateAddress(entry.address))) {
    throw new LookupError(
      'Private or local network addresses cannot be looked up.',
    )
  }
}

/**
 * GET a public URL as bytes. Same address checks as fetchPublicUrl (on every
 * redirect hop), with a caller's byte cap and timeout for pictures pasted
 * from a web page.
 */
export async function fetchPublicBinary(
  input: string,
  options: {
    signal?: AbortSignal
    timeoutMs?: number
    maxBytes?: number
    accept?: string
  } = {},
): Promise<{
  status: number
  bytes: Uint8Array
  contentType: string
  url: string
}> {
  const timeout = AbortSignal.timeout(options.timeoutMs ?? LOOKUP_TIMEOUT_MS)
  const signal = options.signal
    ? AbortSignal.any([options.signal, timeout])
    : timeout
  const maxBytes = options.maxBytes ?? MAX_BODY_BYTES
  let url = new URL(input)
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    await assertPublicHost(url)
    let response: Response
    try {
      response = await fetch(url, {
        headers: {
          'User-Agent': LOOKUP_USER_AGENT,
          Accept: options.accept ?? '*/*',
        },
        credentials: 'omit',
        referrerPolicy: 'no-referrer',
        redirect: 'manual',
        signal,
      })
    } catch (error) {
      throw new LookupError(
        `Could not fetch ${url.host}: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
    const location = response.headers.get('location')
    if (response.status >= 300 && response.status < 400 && location) {
      await response.body?.cancel()
      url = new URL(location, url)
      continue
    }
    const declared = Number(response.headers.get('content-length'))
    if (Number.isFinite(declared) && declared > maxBytes) {
      await response.body?.cancel()
      throw new LookupError('The response is too large.')
    }
    const bytes = await readBytes(response, maxBytes)
    return {
      status: response.status,
      bytes,
      contentType: response.headers.get('content-type') ?? '',
      url: url.toString(),
    }
  }
  throw new LookupError('Too many redirects.')
}

async function readBytes(
  response: Response,
  maxBytes: number,
): Promise<Uint8Array> {
  const reader = response.body?.getReader()
  if (!reader) return new Uint8Array()
  const chunks: Uint8Array[] = []
  let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.length
    if (size > maxBytes) {
      await reader.cancel()
      throw new LookupError('The response is too large.')
    }
    chunks.push(value)
  }
  const bytes = new Uint8Array(size)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.length
  }
  return bytes
}

/** GET a user-supplied web page, refusing private destinations at every hop. */
export async function fetchPublicUrl(
  input: string,
  signal?: AbortSignal,
): Promise<{ status: number; body: string; contentType: string; url: string }> {
  let url = new URL(input)
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    await assertPublicHost(url)
    let response: Response
    try {
      response = await fetch(url, {
        headers: {
          'User-Agent': LOOKUP_USER_AGENT,
          Accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.5',
        },
        redirect: 'manual',
        signal: withTimeout(signal),
      })
    } catch (error) {
      throw new LookupError(
        `Could not fetch ${url.host}: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
    const location = response.headers.get('location')
    if (response.status >= 300 && response.status < 400 && location) {
      await response.body?.cancel()
      url = new URL(location, url)
      continue
    }
    return {
      status: response.status,
      body: await readBody(response),
      contentType: response.headers.get('content-type') ?? '',
      url: url.toString(),
    }
  }
  throw new LookupError('Too many redirects.')
}

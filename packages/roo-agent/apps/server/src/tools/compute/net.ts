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

function isPrivateIpv4(a: number, b: number): boolean {
  return (
    !Number.isFinite(a) ||
    !Number.isFinite(b) ||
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

/** Eight 16-bit groups of an IPv6 address (compressed or with a dotted tail). */
function expandIpv6(ip: string): number[] | null {
  if (!ip || ip.includes('%')) return null
  const halves = ip.split('::')
  if (halves.length > 2) return null
  const parseSide = (part: string): number[] | null => {
    if (!part) return []
    const groups = part.split(':')
    const result: number[] = []
    for (let i = 0; i < groups.length; i++) {
      const group = groups[i] as string
      if (group.includes('.')) {
        if (i !== groups.length - 1) return null
        const parts = group.split('.').map(Number)
        if (
          parts.length !== 4 ||
          parts.some(
            (value) => !Number.isInteger(value) || value < 0 || value > 255,
          )
        ) {
          return null
        }
        result.push(
          ((parts[0] as number) << 8) | (parts[1] as number),
          ((parts[2] as number) << 8) | (parts[3] as number),
        )
        continue
      }
      if (!/^[0-9a-f]{1,4}$/.test(group)) return null
      result.push(Number.parseInt(group, 16))
    }
    return result
  }
  if (halves.length === 1) {
    const all = parseSide(halves[0] as string)
    return all && all.length === 8 ? all : null
  }
  const left = parseSide(halves[0] as string)
  const right = parseSide(halves[1] as string)
  if (!left || !right) return null
  const missing = 8 - left.length - right.length
  if (missing < 1) return null
  return [...left, ...Array<number>(missing).fill(0), ...right]
}

function isPrivateIpv6(groups: number[]): boolean {
  const [first] = groups as [number, ...number[]]
  const allZero = (from: number, to: number) =>
    groups.slice(from, to).every((value) => value === 0)
  const embedsPrivateIpv4 = () =>
    isPrivateIpv4((groups[6] as number) >> 8, (groups[6] as number) & 0xff)
  // ::ffff:a.b.c.d (IPv4-mapped) and ::ffff:0:a.b.c.d (IPv4-translated)
  if (allZero(0, 5) && groups[5] === 0xffff) return embedsPrivateIpv4()
  if (allZero(0, 4) && groups[4] === 0xffff && groups[5] === 0) {
    return embedsPrivateIpv4()
  }
  // ::, ::1 and the deprecated IPv4-compatible ::a.b.c.d
  if (allZero(0, 6)) return true
  // 64:ff9b::/96 (well-known NAT64) and 64:ff9b:1::/48 (local-use NAT64)
  if (first === 0x64 && groups[1] === 0xff9b) {
    if (groups[2] === 0x1) return true
    if (allZero(2, 6)) return embedsPrivateIpv4()
  }
  if ((first & 0xfe00) === 0xfc00) return true // unique local
  if ((first & 0xffc0) === 0xfe80) return true // link-local
  if ((first & 0xffc0) === 0xfec0) return true // deprecated site-local
  if ((first & 0xff00) === 0xff00) return true // multicast
  return false
}

/** True for addresses a public lookup must never reach. */
export function isPrivateAddress(address: string): boolean {
  const ip = address.toLowerCase().replace(/^\[|\]$/g, '')
  if (isIP(ip) === 4) {
    const [a, b] = ip.split('.').map(Number)
    return isPrivateIpv4(a as number, b as number)
  }
  if (isIP(ip) === 6) {
    const groups = expandIpv6(ip)
    return groups ? isPrivateIpv6(groups) : true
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

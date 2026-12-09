/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

/**
 * Site API adapters: typed calls to the JSON endpoints a site's own pages
 * use, discovered from captured traffic and replayed from the page with the
 * user's cookies (no tokens are stored).
 *
 * This module is pure: URL templating, grouping captured requests into
 * endpoint candidates, a small JSON-shape inference used as the response
 * schema, building a request from an adapter and arguments, and checking a
 * response against the saved shape. The tool and the per-site store are in
 * site-api-tool.ts and site-api-store.ts.
 */

export type ParamLocation = 'path' | 'query'
export type ParamType = 'string' | 'number' | 'boolean'

export interface AdapterParam {
  name: string
  in: ParamLocation
  type: ParamType
  required: boolean
  /** A value seen in captured traffic, as a hint. Never a secret header. */
  example?: string
}

/** A loose JSON Schema subset: enough to describe and check a response. */
export interface JsonShape {
  type: 'object' | 'array' | 'string' | 'number' | 'boolean' | 'null' | 'mixed'
  properties?: Record<string, JsonShape>
  items?: JsonShape
}

export interface SiteApiAdapter {
  name: string
  description?: string
  method: string
  /** Absolute URL with {param} path placeholders; query params are in `params`. */
  urlTemplate: string
  params: AdapterParam[]
  /** Whether the call sends a JSON body (passed as the `body` argument). */
  hasBody: boolean
  responseShape?: JsonShape
  createdAt: number
  lastUsedAt?: number
}

export interface CapturedRequest {
  requestId: string
  url: string
  method: string
  type: string
  status?: number
  mimeType?: string
  postData?: string
}

export interface EndpointCandidate {
  index: number
  method: string
  urlTemplate: string
  params: AdapterParam[]
  hasBody: boolean
  count: number
  status?: number
  exampleRequestId: string
  suggestedName: string
}

export const SITE_API_LIMITS = {
  MAX_CANDIDATES: 40,
  MAX_ADAPTERS_PER_SITE: 50,
  MAX_SHAPE_DEPTH: 4,
  MAX_SHAPE_KEYS: 40,
  MAX_NAME_CHARS: 48,
} as const

const ID_SEGMENT = [
  /^\d+$/, // 12345
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i, // uuid
  /^[0-9a-f]{16,}$/i, // hex ids, hashes
  /^(?=.*\d)[A-Za-z0-9_-]{20,}$/, // long opaque ids with digits
]

export function looksLikeId(segment: string): boolean {
  return ID_SEGMENT.some((pattern) => pattern.test(segment))
}

/** "repos" -> "repo_id"; falls back to "id". */
function idName(previous: string | undefined, taken: Set<string>): string {
  const base = previous
    ? `${previous
        .replace(/[^a-zA-Z0-9]/g, '_')
        .replace(/ies$/, 'y')
        .replace(/s$/, '')}_id`
    : 'id'
  let name = base.toLowerCase()
  for (let n = 2; taken.has(name); n++) name = `${base.toLowerCase()}${n}`
  taken.add(name)
  return name
}

function typeOfValue(value: string): ParamType {
  if (/^-?\d+(\.\d+)?$/.test(value)) return 'number'
  if (value === 'true' || value === 'false') return 'boolean'
  return 'string'
}

/** Turns a concrete URL into a template plus the parameters it varies by. */
export function templateUrl(rawUrl: string): {
  urlTemplate: string
  params: AdapterParam[]
} {
  const url = new URL(rawUrl)
  const taken = new Set<string>()
  const params: AdapterParam[] = []
  const segments = url.pathname.split('/')
  const templated = segments.map((segment, index) => {
    if (!segment || !looksLikeId(decodeURIComponent(segment))) return segment
    const name = idName(segments[index - 1] || undefined, taken)
    params.push({
      name,
      in: 'path',
      type: typeOfValue(segment),
      required: true,
      example: decodeURIComponent(segment),
    })
    return `{${name}}`
  })
  for (const [name, value] of url.searchParams) {
    if (params.some((p) => p.in === 'query' && p.name === name)) continue
    params.push({
      name,
      in: 'query',
      type: typeOfValue(value),
      required: false,
      example: value.slice(0, 80),
    })
  }
  return {
    urlTemplate: `${url.origin}${templated.join('/')}`,
    params,
  }
}

function isJson(mimeType: string | undefined): boolean {
  return /\bjson\b|\+json/i.test(mimeType ?? '')
}

/** A snake_case tool-friendly name from a method and path template. */
export function suggestName(method: string, urlTemplate: string): string {
  const path = new URL(urlTemplate.replace(/[{}]/g, '')).pathname
  const words = path
    .split('/')
    .filter((part) => part && !/^(api|v\d+|graphql|rest|json)$/i.test(part))
    .filter((part) => !/_id\d*$|^id\d*$/.test(part))
    .slice(-3)
    .map((part) => part.replace(/[^a-zA-Z0-9]+/g, '_'))
  const verb =
    method === 'GET'
      ? 'get'
      : method === 'DELETE'
        ? 'delete'
        : method === 'POST'
          ? 'post'
          : method.toLowerCase()
  return sanitizeName([verb, ...words].join('_'))
}

export function sanitizeName(name: string): string {
  return (
    name
      .toLowerCase()
      .replace(/[^a-z0-9_]+/g, '_')
      .replace(/_+/g, '_')
      .replace(/^_|_$/g, '')
      .slice(0, SITE_API_LIMITS.MAX_NAME_CHARS) || 'call'
  )
}

/**
 * Groups captured JSON requests into endpoint candidates (method + URL
 * template), most frequent first. Only Fetch/XHR requests on the page's site
 * with a JSON response or JSON body are considered.
 */
export function discoverEndpoints(
  requests: readonly CapturedRequest[],
  site: string,
): EndpointCandidate[] {
  const groups = new Map<string, Omit<EndpointCandidate, 'index'>>()
  for (const request of requests) {
    if (request.type !== 'Fetch' && request.type !== 'XHR') continue
    let host: string
    try {
      host = new URL(request.url).hostname
    } catch {
      continue
    }
    if (!sameSite(site, host)) continue
    const jsonBody =
      request.postData !== undefined && looksLikeJson(request.postData)
    if (!isJson(request.mimeType) && !jsonBody) continue
    const { urlTemplate, params } = templateUrl(request.url)
    const method = request.method.toUpperCase()
    const key = `${method} ${urlTemplate}`
    const existing = groups.get(key)
    if (existing) {
      existing.count++
      for (const param of params) {
        if (
          !existing.params.some(
            (p) => p.name === param.name && p.in === param.in,
          )
        ) {
          existing.params.push(param)
        }
      }
      continue
    }
    groups.set(key, {
      method,
      urlTemplate,
      params,
      hasBody:
        method !== 'GET' && method !== 'HEAD' && request.postData !== undefined,
      count: 1,
      ...(request.status !== undefined && { status: request.status }),
      exampleRequestId: request.requestId,
      suggestedName: suggestName(method, urlTemplate),
    })
  }
  return [...groups.values()]
    .sort((a, b) => b.count - a.count)
    .slice(0, SITE_API_LIMITS.MAX_CANDIDATES)
    .map((candidate, index) => ({ index: index + 1, ...candidate }))
}

function looksLikeJson(text: string): boolean {
  const trimmed = text.trimStart()
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return false
  try {
    JSON.parse(text)
    return true
  } catch {
    return false
  }
}

/** Host without "www.", lower case. */
export function siteOf(host: string): string {
  return host
    .toLowerCase()
    .replace(/^www\./, '')
    .replace(/\.$/, '')
}

/** Whether `host` is `site` or one of its subdomains (api.example.com for example.com). */
export function sameSite(site: string, host: string): boolean {
  const h = siteOf(host)
  return h === site || h.endsWith(`.${site}`) || site.endsWith(`.${h}`)
}

/** Infers the shape of a JSON value, merging array items. */
export function inferShape(value: unknown, depth = 0): JsonShape {
  if (value === null) return { type: 'null' }
  if (Array.isArray(value)) {
    if (depth >= SITE_API_LIMITS.MAX_SHAPE_DEPTH || value.length === 0) {
      return { type: 'array' }
    }
    let items = inferShape(value[0], depth + 1)
    for (const item of value.slice(1, 20)) {
      items = mergeShapes(items, inferShape(item, depth + 1))
    }
    return { type: 'array', items }
  }
  switch (typeof value) {
    case 'string':
      return { type: 'string' }
    case 'number':
      return { type: 'number' }
    case 'boolean':
      return { type: 'boolean' }
    case 'object': {
      if (depth >= SITE_API_LIMITS.MAX_SHAPE_DEPTH) return { type: 'object' }
      const properties: Record<string, JsonShape> = {}
      for (const [key, child] of Object.entries(value as object).slice(
        0,
        SITE_API_LIMITS.MAX_SHAPE_KEYS,
      )) {
        properties[key] = inferShape(child, depth + 1)
      }
      return { type: 'object', properties }
    }
    default:
      return { type: 'mixed' }
  }
}

function mergeShapes(a: JsonShape, b: JsonShape): JsonShape {
  if (a.type !== b.type) {
    if (a.type === 'null') return b
    if (b.type === 'null') return a
    return { type: 'mixed' }
  }
  if (a.type === 'object') {
    const properties = { ...(a.properties ?? {}) }
    for (const [key, shape] of Object.entries(b.properties ?? {})) {
      const existing = properties[key]
      properties[key] = existing ? mergeShapes(existing, shape) : shape
    }
    return { type: 'object', properties }
  }
  if (a.type === 'array' && a.items && b.items) {
    return { type: 'array', items: mergeShapes(a.items, b.items) }
  }
  return a
}

/** One line per level, e.g. `{ items: [{ id: number, name: string }], total: number }`. */
export function describeShape(shape: JsonShape | undefined, depth = 0): string {
  if (!shape) return 'unknown'
  if (shape.type === 'array') {
    // An array does not add a level: `[{ id: number }]` reads as one.
    return shape.items ? `[${describeShape(shape.items, depth)}]` : '[]'
  }
  if (shape.type !== 'object' || !shape.properties) return shape.type
  if (depth >= 2) return '{…}'
  const entries = Object.entries(shape.properties)
  const shown = entries
    .slice(0, 12)
    .map(([key, child]) => `${key}: ${describeShape(child, depth + 1)}`)
  return `{ ${shown.join(', ')}${entries.length > 12 ? ', …' : ''} }`
}

/** Top-level differences between a response and the saved shape. */
export function shapeDrift(
  saved: JsonShape | undefined,
  value: unknown,
): string[] {
  if (!saved || saved.type === 'mixed') return []
  const actual = inferShape(value)
  if (actual.type !== saved.type && actual.type !== 'null') {
    return [`expected ${saved.type}, got ${actual.type}`]
  }
  const target = saved.type === 'array' ? saved.items : saved
  const got = actual.type === 'array' ? actual.items : actual
  if (target?.type !== 'object' || got?.type !== 'object') return []
  const missing = Object.keys(target.properties ?? {}).filter(
    (key) => !(key in (got.properties ?? {})),
  )
  return missing.length
    ? [`missing keys: ${missing.slice(0, 10).join(', ')}`]
    : []
}

export interface BuiltRequest {
  url: string
  method: string
  body?: string
}

/** Fills an adapter's template from call arguments; throws on a missing or bad value. */
export function buildRequest(
  adapter: SiteApiAdapter,
  args: Record<string, unknown>,
): BuiltRequest {
  let url = adapter.urlTemplate
  const query = new URLSearchParams()
  for (const param of adapter.params) {
    const value = args[param.name]
    if (value === undefined || value === null || value === '') {
      if (param.required) throw new Error(`missing parameter "${param.name}"`)
      continue
    }
    if (typeof value === 'object') {
      throw new Error(`parameter "${param.name}" must be a ${param.type}`)
    }
    const text = String(value)
    if (param.in === 'path') {
      url = url.replace(`{${param.name}}`, encodeURIComponent(text))
    } else {
      query.set(param.name, text)
    }
  }
  if (/\{[a-z0-9_]+\}/i.test(url)) {
    throw new Error('the URL template still has unfilled parameters')
  }
  const queryString = query.toString()
  const built: BuiltRequest = {
    url: queryString ? `${url}?${queryString}` : url,
    method: adapter.method,
  }
  if (adapter.hasBody && args.body !== undefined) {
    built.body =
      typeof args.body === 'string' ? args.body : JSON.stringify(args.body)
  }
  return built
}

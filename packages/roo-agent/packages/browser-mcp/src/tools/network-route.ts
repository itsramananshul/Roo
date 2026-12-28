import { STATUS_CODES } from 'node:http'
import type {
  HeaderEntry,
  RequestPattern,
  RequestPausedEvent,
} from '@roo/cdp-protocol/domains/fetch'
import { z } from 'zod/v4'
import { emulate } from './emulate'
import {
  defineTool,
  errorResult,
  executeTool,
  type ToolResult,
  textResult,
} from './framework'
import { fullPostData, networkCaptureFor } from './network-capture'
import { writeTempToolOutputFile } from './output-file'
import { getPageMonitor, monitorState, type PageMonitor } from './page-monitor'
import {
  originOf,
  PAGE_REQUEST_LIMITS,
  pageRequest,
  responseContent,
  statusLabel,
} from './page-request'
import { wrapUntrusted } from './trust-boundary'

/**
 * `network_route`: change what a page's requests do, for testing and for
 * working around broken sites.
 *
 * Routes live on the page's passive monitor session (page-monitor.ts) and use
 * CDP Fetch interception: Fetch.enable is called with one pattern per route,
 * so only candidate requests pause; each paused request goes to the first
 * matching route (block / fulfil with a stub / rewrite request headers) or is
 * continued untouched. Routes last until removed, the agent's run ends or the
 * session detaches.
 */

const MAX_ROUTES = 50
const REPLAY_INLINE_MAX_CHARS = 20_000
const STUB_BODY_MAX_CHARS = 1_000_000

export type RouteEffect = 'block' | 'fulfill' | 'headers'

export interface NetworkRoute {
  id: string
  urlPattern: string
  method?: string
  resourceType?: string
  effect: RouteEffect
  status?: number
  body?: string
  contentType?: string
  responseHeaders?: Record<string, string>
  /** Request headers to set; an empty string removes the header. */
  requestHeaders?: Record<string, string>
  /** Remove the route after this many matches. */
  times?: number
  hits: number
  /** Why the browser refused this route's answer; the request was blocked. */
  error?: string
}

interface RouteState {
  routes: NetworkRoute[]
  nextId: number
  listening: boolean
  fetchEnabled: boolean
}

function routeState(monitor: PageMonitor): RouteState {
  return monitorState(monitor, 'routes', () => ({
    routes: [],
    nextId: 1,
    listening: false,
    fetchEnabled: false,
  }))
}

/** Glob with `*` (any run) and `?` (one char), the syntax Fetch patterns use. */
export function globToRegExp(glob: string): RegExp {
  let source = ''
  for (const char of glob) {
    if (char === '*') source += '.*'
    else if (char === '?') source += '.'
    else source += char.replace(/[.+^${}()|[\]\\/]/g, '\\$&')
  }
  return new RegExp(`^${source}$`, 'i')
}

/** The first route that applies to a paused request, if any. */
export function matchRoute(
  routes: readonly NetworkRoute[],
  request: { url: string; method: string; resourceType: string },
): NetworkRoute | undefined {
  return routes.find(
    (route) =>
      globToRegExp(route.urlPattern).test(request.url) &&
      (!route.method ||
        route.method.toUpperCase() === request.method.toUpperCase()) &&
      (!route.resourceType ||
        route.resourceType.toLowerCase() ===
          request.resourceType.toLowerCase()),
  )
}

/** Applies set/remove instructions (empty value removes) to request headers. */
export function mergeRequestHeaders(
  original: Record<string, string>,
  changes: Record<string, string>,
): HeaderEntry[] {
  const merged = new Map<string, HeaderEntry>()
  for (const [name, value] of Object.entries(original)) {
    merged.set(name.toLowerCase(), { name, value: String(value) })
  }
  for (const [name, value] of Object.entries(changes)) {
    if (value === '') merged.delete(name.toLowerCase())
    else merged.set(name.toLowerCase(), { name, value })
  }
  return [...merged.values()]
}

/** Response headers for a stub, with a Content-Type unless the caller set one. */
export function stubHeaders(route: NetworkRoute): HeaderEntry[] {
  const headers = Object.entries(route.responseHeaders ?? {}).map(
    ([name, value]) => ({ name, value }),
  )
  if (!headers.some((h) => h.name.toLowerCase() === 'content-type')) {
    headers.push({
      name: 'Content-Type',
      value: route.contentType ?? guessContentType(route.body ?? ''),
    })
  }
  return headers
}

const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/
/** Request headers Chromium refuses to have set, along with the whole change. */
const UNSETTABLE_REQUEST_HEADERS = new Set([
  'content-length',
  'cookie2',
  'host',
  'keep-alive',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
])

/** Why the browser would refuse these headers, or null when it takes them. */
function headerProblem(
  headers: Record<string, string> | undefined,
  kind: 'request' | 'response',
): string | null {
  for (const [name, value] of Object.entries(headers ?? {})) {
    // An empty request value only removes the header.
    if (kind === 'request' && value === '') continue
    if (!HEADER_NAME.test(name)) {
      return `${JSON.stringify(name)} is not a valid header name`
    }
    if (/[\r\n\0]/.test(value)) {
      return `the value of ${name} contains a line break or null character`
    }
    const lower = name.toLowerCase()
    if (
      kind === 'request' &&
      (UNSETTABLE_REQUEST_HEADERS.has(lower) || lower.startsWith('proxy-'))
    ) {
      return `the browser does not allow setting ${name}`
    }
  }
  return null
}

function ruleHeaderProblem(rule: {
  effect?: RouteEffect
  contentType?: string
  requestHeaders?: Record<string, string>
  responseHeaders?: Record<string, string>
}): string | null {
  if (rule.effect === 'headers') {
    return headerProblem(rule.requestHeaders, 'request')
  }
  if (rule.effect !== 'fulfill') return null
  return (
    headerProblem(rule.responseHeaders, 'response') ??
    headerProblem({ 'Content-Type': rule.contentType ?? '' }, 'response')
  )
}

function guessContentType(body: string): string {
  const trimmed = body.trimStart()
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    return 'application/json'
  }
  if (trimmed.startsWith('<')) return 'text/html; charset=utf-8'
  return 'text/plain; charset=utf-8'
}

/** Fetch.enable patterns: one per distinct route pattern (resource type kept when uniform). */
export function fetchPatterns(
  routes: readonly NetworkRoute[],
): RequestPattern[] {
  const seen = new Set<string>()
  const patterns: RequestPattern[] = []
  for (const route of routes) {
    if (seen.has(route.urlPattern)) continue
    seen.add(route.urlPattern)
    patterns.push({ urlPattern: route.urlPattern, requestStage: 'Request' })
  }
  return patterns
}

async function syncInterception(
  monitor: PageMonitor,
  state: RouteState,
): Promise<void> {
  monitor.setPinned('routes', state.routes.length > 0)
  if (!state.listening) {
    monitor.on('Fetch.requestPaused', (params) => {
      void handlePaused(monitor, state, params as RequestPausedEvent)
    })
    state.listening = true
  }
  if (state.routes.length === 0) {
    if (state.fetchEnabled) {
      await monitor.session.Fetch.disable().catch(() => {})
      state.fetchEnabled = false
    }
    return
  }
  // Re-enabling replaces the pattern set in place.
  await monitor.session.Fetch.enable({ patterns: fetchPatterns(state.routes) })
  state.fetchEnabled = true
}

/** Removes every route on a page, for when its tab goes back to the user. */
export async function clearRoutes(monitor: PageMonitor): Promise<number> {
  const state = routeState(monitor)
  const count = state.routes.length
  if (count === 0) return 0
  state.routes = []
  await syncInterception(monitor, state)
  return count
}

async function handlePaused(
  monitor: PageMonitor,
  state: RouteState,
  event: RequestPausedEvent,
): Promise<void> {
  const fetch = monitor.session.Fetch
  const route = matchRoute(state.routes, {
    url: event.request.url,
    method: event.request.method,
    resourceType: event.resourceType,
  })
  let usedUp = false
  try {
    if (!route) {
      await fetch.continueRequest({ requestId: event.requestId })
      return
    }
    route.hits++
    if (route.times !== undefined && route.hits >= route.times) {
      state.routes = state.routes.filter((r) => r !== route)
      usedUp = true
    }
    switch (route.effect) {
      case 'block':
        await fetch.failRequest({
          requestId: event.requestId,
          errorReason: 'BlockedByClient',
        })
        return
      case 'fulfill':
        await fetch.fulfillRequest({
          requestId: event.requestId,
          responseCode: route.status ?? 200,
          // Required for codes Chromium has no name for, such as 529.
          responsePhrase: STATUS_CODES[route.status ?? 200] ?? 'Unknown',
          responseHeaders: stubHeaders(route),
          body: Buffer.from(route.body ?? '', 'utf8').toString('base64'),
        })
        return
      case 'headers':
        await fetch.continueRequest({
          requestId: event.requestId,
          headers: mergeRequestHeaders(
            event.request.headers as Record<string, string>,
            route.requestHeaders ?? {},
          ),
        })
        return
    }
  } catch (error) {
    // Never leave the request paused, and never send it to the server without
    // the change the route asked for. Fails too if it was canceled meanwhile.
    try {
      await fetch.failRequest({
        requestId: event.requestId,
        errorReason: 'BlockedByClient',
      })
      if (route) {
        route.error = error instanceof Error ? error.message : String(error)
      }
    } catch {}
  } finally {
    // Only after the answer: Fetch.disable lets every paused request through.
    if (usedUp) await syncInterception(monitor, state).catch(() => {})
  }
}

function describeRoute(route: NetworkRoute): string {
  const filters = [
    route.method && `method ${route.method.toUpperCase()}`,
    route.resourceType && `type ${route.resourceType}`,
    route.times !== undefined && `${route.times}x`,
  ]
    .filter(Boolean)
    .join(', ')
  const effect =
    route.effect === 'fulfill'
      ? `fulfill ${route.status ?? 200} (${route.body?.length ?? 0} chars)`
      : route.effect === 'headers'
        ? `set headers ${Object.keys(route.requestHeaders ?? {}).join(', ')}`
        : 'block'
  return `${route.id}: ${route.urlPattern}${filters ? ` [${filters}]` : ''} -> ${effect}; ${route.hits} hit(s)${
    route.error ? `; NOT APPLIED, request blocked instead (${route.error})` : ''
  }`
}

const headerMap = z.record(z.string().max(200), z.string().max(8_000))

export const network_route = defineTool({
  name: 'network_route',
  description:
    'Change what one page\'s requests do, then reload or act to see the effect. `add` a route for requests whose URL matches `urlPattern` (glob, * and ?), optionally filtered by method/resourceType: effect "block" fails them, "fulfill" answers with a stub (status, body, contentType, responseHeaders) without hitting the server, "headers" rewrites request headers (empty value removes one). `list`/`remove`/`clear` manage routes. `offline`/`online` cut or restore the page\'s network. `replay` re-sends a request captured by `network` (by requestId) from the page itself with the user\'s cookies; same-origin only, optional method/body/headers overrides. Routes and offline last until removed or your run ends.',
  input: z
    .object({
      page: z.number().int().describe('Page id from `tabs`.'),
      action: z
        .enum(['add', 'list', 'remove', 'clear', 'offline', 'online', 'replay'])
        .default('list'),
      urlPattern: z
        .string()
        .min(1)
        .max(2_000)
        .optional()
        .describe('add: URL glob, e.g. "*://*.example.com/api/*".'),
      method: z
        .string()
        .max(16)
        .optional()
        .describe('add: only this method; replay: override method.'),
      resourceType: z
        .string()
        .max(32)
        .optional()
        .describe(
          'add: only this resource type, e.g. "XHR", "Fetch", "Script", "Image".',
        ),
      effect: z.enum(['block', 'fulfill', 'headers']).optional(),
      status: z.number().int().min(100).max(599).optional(),
      body: z
        .string()
        .max(STUB_BODY_MAX_CHARS)
        .optional()
        .describe('add fulfill: stub body; replay: override request body.'),
      contentType: z.string().max(200).optional(),
      responseHeaders: headerMap.optional(),
      requestHeaders: headerMap
        .optional()
        .describe('add headers / replay: request headers to set ("" removes).'),
      times: z.number().int().min(1).max(10_000).optional(),
      id: z.string().max(20).optional().describe('remove: route id from list.'),
      requestId: z
        .string()
        .max(200)
        .optional()
        .describe('replay: request id from `network list`.'),
    })
    .strict(),
  annotations: {
    title: 'Route, mock and replay requests',
    destructiveHint: true,
  },
  handler: async (args, ctx) => {
    switch (args.action) {
      case 'offline':
      case 'online':
        return await toggleOffline(ctx, args.page, args.action === 'offline')
      case 'replay':
        return await replay(ctx.session, args)
    }

    const monitor = await getPageMonitor(ctx.session, args.page)
    const state = routeState(monitor)
    switch (args.action) {
      case 'list':
        return textResult(
          state.routes.length
            ? state.routes.map(describeRoute).join('\n')
            : 'No routes on this page.',
          { page: args.page, routes: state.routes },
        )
      case 'clear':
        state.routes = []
        await syncInterception(monitor, state)
        return textResult('All routes removed.', {
          page: args.page,
          routes: [],
        })
      case 'remove': {
        const before = state.routes.length
        state.routes = state.routes.filter((route) => route.id !== args.id)
        if (state.routes.length === before) {
          return errorResult(
            `network_route remove: no route ${args.id ?? '(id missing)'}.`,
          )
        }
        await syncInterception(monitor, state)
        return textResult(`Removed route ${args.id}.`, {
          page: args.page,
          routes: state.routes,
        })
      }
      case 'add': {
        if (!args.urlPattern || !args.effect) {
          return errorResult(
            'network_route add: urlPattern and effect are required.',
          )
        }
        if (args.effect === 'headers' && !args.requestHeaders) {
          return errorResult(
            'network_route add: effect "headers" needs requestHeaders.',
          )
        }
        const badHeader = ruleHeaderProblem(args)
        if (badHeader) {
          return errorResult(`network_route add: ${badHeader}.`)
        }
        if (state.routes.length >= MAX_ROUTES) {
          return errorResult(
            `network_route add: at most ${MAX_ROUTES} routes per page; remove some first.`,
          )
        }
        const route: NetworkRoute = {
          id: `r${state.nextId++}`,
          urlPattern: args.urlPattern,
          effect: args.effect,
          hits: 0,
          ...(args.method && { method: args.method }),
          ...(args.resourceType && { resourceType: args.resourceType }),
          ...(args.status !== undefined && { status: args.status }),
          ...(args.body !== undefined && { body: args.body }),
          ...(args.contentType && { contentType: args.contentType }),
          ...(args.responseHeaders && {
            responseHeaders: args.responseHeaders,
          }),
          ...(args.requestHeaders && { requestHeaders: args.requestHeaders }),
          ...(args.times !== undefined && { times: args.times }),
        }
        state.routes.push(route)
        await syncInterception(monitor, state)
        return textResult(
          `Added route ${describeRoute(route)}. Reload or act on the page to apply it to new requests.`,
          { page: args.page, route },
        )
      }
    }
    return errorResult('network_route: unsupported action.')
  },
})

async function toggleOffline(
  ctx: Parameters<typeof executeTool>[2],
  page: number,
  offline: boolean,
): Promise<ToolResult> {
  // Reuses emulate's network override so `emulate status` agrees with us.
  const result = await executeTool(
    emulate,
    offline
      ? { page, action: 'set', network: 'offline' }
      : { page, action: 'reset', only: ['network'] },
    ctx,
  )
  if (result.isError) return result
  return textResult(
    offline
      ? `Page ${page} is offline: its requests fail as with no connection. Use action "online" to restore.`
      : `Page ${page} is back online.`,
    { page, offline },
  )
}

async function replay(
  session: Parameters<typeof getPageMonitor>[0],
  args: {
    page: number
    requestId?: string
    method?: string
    body?: string
    requestHeaders?: Record<string, string>
  },
): Promise<ToolResult> {
  if (!args.requestId) {
    return errorResult(
      'network_route replay: requestId is required (from network list).',
    )
  }
  const monitor = await getPageMonitor(session, args.page)
  const entry = networkCaptureFor(monitor).entries.get(args.requestId)
  if (!entry) {
    return errorResult(
      `network_route replay: request ${args.requestId} is not in this page's capture. Start capture with network action="start", reproduce it, then use an id from network list.`,
    )
  }
  const pageUrl = (await session.pages.refresh(args.page))?.url ?? ''
  const requestOrigin = originOf(entry.url)
  if (!requestOrigin || requestOrigin !== originOf(pageUrl)) {
    return errorResult(
      `network_route replay: only same-origin requests can be replayed (request ${requestOrigin ?? 'unknown'}, page ${originOf(pageUrl) ?? 'unknown'}). Navigate the page to that origin first.`,
    )
  }
  if (args.body && args.body.length > PAGE_REQUEST_LIMITS.BODY_MAX_CHARS) {
    return errorResult('network_route replay: body is too large.')
  }
  const method = (args.method ?? entry.method).toUpperCase()
  const body =
    args.body ??
    (method === 'GET' || method === 'HEAD'
      ? undefined
      : await fullPostData(monitor, entry))
  if (body === null) {
    return errorResult(
      `network_route replay: nothing was sent, because the complete body of request ${args.requestId} is no longer available. Give the whole body in \`body\` to send it.`,
    )
  }
  const { session: pageSession } = await session.pages.getSession(args.page)
  const headers = Object.fromEntries(
    mergeRequestHeaders(entry.requestHeaders, args.requestHeaders ?? {}).map(
      (header) => [header.name, header.value],
    ),
  )
  const response = await pageRequest(pageSession, entry.url, {
    method,
    headers,
    ...(body !== undefined && { body }),
  })
  if (response.error) {
    return errorResult(
      `network_route replay: the request failed in the page.\n${wrapUntrusted(response.error, entry.url)}`,
    )
  }
  const head = `${method} ${entry.url} -> ${statusLabel(response.status)}`
  const structured = {
    page: args.page,
    requestId: args.requestId,
    status: response.status,
    contentType: response.contentType,
    length: response.text.length,
    ...(response.truncated && { truncated: true }),
  }
  if (response.text.length <= REPLAY_INLINE_MAX_CHARS) {
    return textResult(
      `${head}\n${wrapUntrusted(responseContent(response), entry.url)}`,
      structured,
    )
  }
  const path = await writeTempToolOutputFile({
    toolName: 'network-replay',
    extension: 'txt',
    content: wrapUntrusted(response.text, entry.url),
  })
  const saved = response.truncated
    ? `The site's answer was cut at ${PAGE_REQUEST_LIMITS.RESPONSE_MAX_CHARS} characters; only ${response.text.length} characters were kept and saved to: ${path}. The rest of the answer is missing.`
    : `Body too long to show inline; ${response.text.length} chars saved to: ${path}`
  return textResult(
    `${head}\n${wrapUntrusted(responseContent(response, response.text.slice(0, REPLAY_INLINE_MAX_CHARS)), entry.url)}\n\n${saved}`,
    { ...structured, path },
  )
}

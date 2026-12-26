/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

/**
 * `site_api` and the per-adapter `api_<site>_<name>` tools.
 *
 * Flow: capture traffic with `network action="start"`, use the site, then
 * `site_api discover` groups the page's JSON requests into endpoints (URL
 * template, parameters, inferred response shape). `save` stores one as a
 * typed adapter for the site; saved adapters appear as their own tools in
 * later catalogues and can be called with `site_api call`. Calls run as
 * `fetch(..., {credentials: 'include'})` inside the page, so they carry the
 * user's cookies and the site's own CORS rules; no token is ever stored.
 */

import type { BrowserSession } from '@roo/browser-core/core/session'
import {
  defineTool,
  errorResult,
  type ToolDefinition,
  type ToolResult,
  textResult,
} from '@roo/browser-mcp/tools/framework'
import {
  type NetworkEntry,
  networkCaptureFor,
} from '@roo/browser-mcp/tools/network-capture'
import { writeTempToolOutputFile } from '@roo/browser-mcp/tools/output-file'
import {
  getPageMonitor,
  monitorState,
} from '@roo/browser-mcp/tools/page-monitor'
import {
  pageRequest,
  responseContent,
  statusLabel,
} from '@roo/browser-mcp/tools/page-request'
import { wrapUntrusted } from '@roo/browser-mcp/tools/trust-boundary'
import { z } from 'zod/v4'
import type { ServerToolScope } from '../../api/services/mcp/server-tools'
import {
  buildRequest,
  describeShape,
  discoverEndpoints,
  type EndpointCandidate,
  inferShape,
  type JsonShape,
  type SiteApiAdapter,
  sameSite,
  sanitizeName,
  shapeDrift,
  siteOf,
  templateUrl,
} from './adapters'
import { getSiteApiStore, type SiteApiStore } from './site-api-store'

const INLINE_RESPONSE_CHARS = 20_000
/** Saved adapters exposed as their own tools; the rest stay callable via site_api. */
export const MAX_ADAPTER_TOOLS = 25
/** Example bodies read to infer response shapes during discovery. */
const SHAPE_SAMPLES = 12

interface DiscoveredCandidate extends EndpointCandidate {
  responseShape?: JsonShape
}

async function pageSite(
  browser: BrowserSession,
  page: number,
): Promise<{ url: string; site: string }> {
  const url = (await browser.pages.refresh(page))?.url ?? ''
  try {
    return { url, site: siteOf(new URL(url).hostname) }
  } catch {
    throw new Error('the page has no web address.')
  }
}

async function discover(
  browser: BrowserSession,
  page: number,
): Promise<ToolResult> {
  const { site } = await pageSite(browser, page)
  const monitor = await getPageMonitor(browser, page)
  const capture = networkCaptureFor(monitor)
  const entries = capture.order
    .map((id) => capture.entries.get(id))
    .filter((entry): entry is NetworkEntry => Boolean(entry?.finished))
  if (entries.length === 0) {
    return errorResult(
      'site_api discover: no captured requests. Run network action="start", use the site so it loads its data, then discover again.',
    )
  }
  const candidates: DiscoveredCandidate[] = discoverEndpoints(entries, site)
  for (const candidate of candidates.slice(0, SHAPE_SAMPLES)) {
    try {
      const { body, base64Encoded } =
        await monitor.session.Network.getResponseBody({
          requestId: candidate.exampleRequestId,
        })
      const text = base64Encoded
        ? Buffer.from(body, 'base64').toString('utf8')
        : body
      candidate.responseShape = inferShape(JSON.parse(text))
    } catch {
      // Body evicted or not JSON: the candidate is still usable.
    }
  }
  monitorState(monitor, 'site-api-candidates', () => ({
    list: [] as DiscoveredCandidate[],
  })).list = candidates
  if (candidates.length === 0) {
    return textResult(
      `No JSON endpoints on ${site} in the ${entries.length} captured requests. Use the part of the site that loads the data, then discover again.`,
      { site, candidates: [] },
    )
  }
  const lines = candidates.map(
    (c) =>
      `#${c.index} ${c.method} ${c.urlTemplate}${
        c.params.some((p) => p.in === 'query')
          ? `?${c.params
              .filter((p) => p.in === 'query')
              .map((p) => p.name)
              .join('&')}`
          : ''
      }  (${c.count}x${c.status ? `, ${c.status}` : ''}${c.hasBody ? ', JSON body' : ''})\n    -> ${describeShape(c.responseShape)}\n    name: ${c.suggestedName}`,
  )
  return textResult(
    wrapUntrusted(
      `JSON endpoints on ${site} (save one with site_api action="save" candidate=N name="..."):\n${lines.join('\n')}`,
      site,
    ),
    { site, candidates },
  )
}

interface SaveArgs {
  page: number
  candidate?: number
  url?: string
  method?: string
  name?: string
  description?: string
}

async function save(
  browser: BrowserSession,
  store: SiteApiStore,
  args: SaveArgs,
): Promise<ToolResult> {
  const { site } = await pageSite(browser, args.page)
  let base: Omit<SiteApiAdapter, 'createdAt' | 'name' | 'description'> & {
    suggestedName: string
  }
  if (args.candidate !== undefined) {
    const monitor = await getPageMonitor(browser, args.page)
    const found = monitorState(monitor, 'site-api-candidates', () => ({
      list: [] as DiscoveredCandidate[],
    })).list.find((c) => c.index === args.candidate)
    if (!found) {
      return errorResult(
        `site_api save: no candidate #${args.candidate}; run site_api discover first.`,
      )
    }
    base = {
      method: found.method,
      urlTemplate: found.urlTemplate,
      params: found.params,
      hasBody: found.hasBody,
      suggestedName: found.suggestedName,
      ...(found.responseShape && { responseShape: found.responseShape }),
    }
  } else if (args.url) {
    const method = (args.method ?? 'GET').toUpperCase()
    const { urlTemplate, params } = templateUrl(args.url)
    base = {
      method,
      urlTemplate,
      params,
      hasBody: method !== 'GET' && method !== 'HEAD',
      suggestedName: sanitizeName(
        `${method}_${new URL(urlTemplate.replace(/[{}]/g, '')).pathname}`,
      ),
    }
  } else {
    return errorResult('site_api save: pass candidate (from discover) or url.')
  }
  if (
    !sameSite(site, new URL(base.urlTemplate.replace(/[{}]/g, '')).hostname)
  ) {
    return errorResult(
      `site_api save: ${base.urlTemplate} is not on ${site}; adapters are saved for the page's own site.`,
    )
  }
  const { suggestedName, ...adapter } = base
  const saved = await store.save(site, {
    ...adapter,
    name: args.name ?? suggestedName,
    ...(args.description && { description: args.description.slice(0, 300) }),
  })
  return textResult(
    `Saved ${site} adapter "${saved.name}": ${saved.method} ${saved.urlTemplate}; params ${saved.params.map((p) => `${p.name}${p.required ? '' : '?'} (${p.in})`).join(', ') || 'none'}. Call it with site_api action="call" name="${saved.name}"; it is also its own tool in new conversations.`,
    { site, adapter: saved },
  )
}

/** Runs a saved adapter from the page and returns its JSON. */
export async function callAdapter(
  browser: BrowserSession,
  store: SiteApiStore,
  page: number,
  site: string,
  adapter: SiteApiAdapter,
  args: Record<string, unknown>,
): Promise<ToolResult> {
  const current = await pageSite(browser, page)
  const target = new URL(adapter.urlTemplate.replace(/[{}]/g, ''))
  if (!sameSite(current.site, target.hostname)) {
    return errorResult(
      `${adapter.name}: page ${page} is on ${current.site}, not ${site}. Open ${target.origin} in a tab first; calls use that page's cookies.`,
    )
  }
  let request: ReturnType<typeof buildRequest>
  try {
    request = buildRequest(adapter, args)
  } catch (error) {
    return errorResult(
      `${adapter.name}: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
  const { session } = await browser.pages.getSession(page)
  const response = await pageRequest(session, request.url, {
    method: request.method,
    headers: {
      accept: 'application/json',
      ...(request.body !== undefined && { 'content-type': 'application/json' }),
    },
    ...(request.body !== undefined && { body: request.body }),
  })
  if (response.error) {
    return errorResult(
      `${adapter.name}: the request failed in the page.\n${wrapUntrusted(response.error, request.url)}`,
    )
  }
  await store.markUsed(site, adapter.name).catch(() => {})
  let parsed: unknown
  let drift: string[] = []
  try {
    parsed = JSON.parse(response.text)
    drift = shapeDrift(adapter.responseShape, parsed)
  } catch {
    drift = ['the response is not JSON']
  }
  const head = `${request.method} ${request.url} -> ${statusLabel(response.status)}${drift.length ? `\nResponse differs from the saved shape (${drift.join('; ')}); the site may have changed this API.` : ''}`
  const structured = {
    status: response.status,
    url: request.url,
    ...(drift.length && { drift }),
  }
  if (response.text.length <= INLINE_RESPONSE_CHARS) {
    return textResult(
      `${head}\n${wrapUntrusted(responseContent(response), request.url)}`,
      {
        ...structured,
        ...(parsed !== undefined && { json: parsed }),
      },
    )
  }
  const path = await writeTempToolOutputFile({
    toolName: 'site-api',
    extension: 'json',
    content: response.text,
  })
  return textResult(
    `${head}\n${wrapUntrusted(responseContent(response, response.text.slice(0, INLINE_RESPONSE_CHARS)), request.url)}\n\nTruncated; ${response.text.length} chars saved to: ${path}`,
    { ...structured, path },
  )
}

function describeAdapter(site: string, adapter: SiteApiAdapter): string {
  const params = adapter.params
    .map((p) => `${p.name}${p.required ? '' : '?'}: ${p.type}`)
    .join(', ')
  return `${site} ${adapter.name}(${params}${adapter.hasBody ? `${params ? ', ' : ''}body` : ''}): ${adapter.method} ${adapter.urlTemplate} -> ${describeShape(adapter.responseShape)}${adapter.description ? ` - ${adapter.description}` : ''}`
}

function listAdapters(store: SiteApiStore, site?: string): ToolResult {
  const entries = site
    ? store.adapters(site).map((adapter) => ({ site, adapter }))
    : store.all()
  return textResult(
    entries.length
      ? entries.map((e) => describeAdapter(e.site, e.adapter)).join('\n')
      : `No saved adapters${site ? ` for ${site}` : ''}.`,
    { ...(site && { site }), adapters: entries },
  )
}

export function createSiteApiTool(
  store: () => SiteApiStore = getSiteApiStore,
): ToolDefinition {
  return defineTool({
    name: 'site_api',
    description:
      'Use a site\'s own JSON API instead of clicking through pages. `discover` lists the JSON endpoints the page called while network capture was on (network action="start" first); `save` stores one as a typed adapter for this site (candidate=N from discover, or a url); `list` shows saved adapters; `call` runs one by name with args, from the page with the user\'s cookies; `delete` removes one. Calls are same-site only and return the JSON.',
    input: z
      .object({
        action: z.enum(['discover', 'save', 'list', 'call', 'delete']),
        page: z.number().int().optional().describe('Page id from `tabs`.'),
        candidate: z.number().int().min(1).optional(),
        url: z
          .string()
          .url()
          .max(4_000)
          .optional()
          .describe('save: a concrete request URL to template.'),
        method: z.string().max(10).optional(),
        name: z
          .string()
          .max(60)
          .optional()
          .describe('save/call/delete: adapter name.'),
        description: z.string().max(300).optional(),
        site: z
          .string()
          .max(253)
          .optional()
          .describe("list/delete: site, default the page's."),
        args: z
          .record(z.string(), z.union([z.string(), z.number(), z.boolean()]))
          .optional()
          .describe('call: parameter values by name.'),
        body: z
          .unknown()
          .optional()
          .describe('call: JSON body for POST/PUT/PATCH adapters.'),
      })
      .strict(),
    annotations: { title: 'Site JSON API adapters' },
    handler: async (args, ctx) => {
      const adapters = store()
      try {
        const needPage = () => {
          if (args.page === undefined) throw new Error('page is required.')
          return args.page
        }
        const siteFor = async () =>
          args.site
            ? siteOf(args.site)
            : (await pageSite(ctx.session, needPage())).site
        switch (args.action) {
          case 'discover':
            return await discover(ctx.session, needPage())
          case 'save':
            return await save(ctx.session, adapters, {
              ...args,
              page: needPage(),
            })
          case 'list':
            return listAdapters(
              adapters,
              args.site || args.page !== undefined
                ? await siteFor()
                : undefined,
            )
          case 'delete': {
            const site = await siteFor()
            if (!args.name)
              return errorResult('site_api delete: name is required.')
            return (await adapters.remove(site, args.name))
              ? textResult(`Deleted ${site} adapter "${args.name}".`)
              : errorResult(
                  `site_api delete: no adapter "${args.name}" for ${site}.`,
                )
          }
          case 'call': {
            const page = needPage()
            const site = await siteFor()
            const adapter = args.name
              ? adapters.find(site, args.name)
              : undefined
            if (!adapter) {
              return errorResult(
                `site_api call: no adapter "${args.name ?? ''}" for ${site}. See site_api action="list".`,
              )
            }
            return await callAdapter(
              ctx.session,
              adapters,
              page,
              site,
              adapter,
              {
                ...(args.args ?? {}),
                ...(args.body !== undefined && { body: args.body }),
              },
            )
          }
        }
      } catch (error) {
        return errorResult(
          `site_api ${args.action}: ${error instanceof Error ? error.message : String(error)}`,
        )
      }
    },
  })
}

/** Tool name for an adapter: api_<site>_<name>, at most 64 characters. */
export function adapterToolName(site: string, name: string): string {
  return `api_${sanitizeName(site.replace(/\./g, '_'))}_${name}`.slice(0, 64)
}

function paramSchema(type: string) {
  return type === 'number'
    ? z.number()
    : type === 'boolean'
      ? z.boolean()
      : z.string()
}

/** One tool per saved adapter, most recently used first. */
export function createAdapterTools(
  store: () => SiteApiStore = getSiteApiStore,
): ToolDefinition[] {
  const seen = new Set<string>()
  return store()
    .all()
    .slice(0, MAX_ADAPTER_TOOLS)
    .flatMap(({ site, adapter }) => {
      const name = adapterToolName(site, adapter.name)
      if (seen.has(name)) return []
      seen.add(name)
      const shape: Record<string, z.ZodType> = {
        page: z.number().int().describe(`Page id of a tab on ${site}.`),
      }
      for (const param of adapter.params) {
        const schema = paramSchema(param.type).describe(
          `${param.in} parameter${param.example ? `, e.g. ${JSON.stringify(param.example)}` : ''}`,
        )
        shape[param.name] = param.required ? schema : schema.optional()
      }
      if (adapter.hasBody)
        shape.body = z.unknown().optional().describe('JSON body.')
      return [
        defineTool({
          name,
          description: `Saved ${site} API: ${adapter.description ?? `${adapter.method} ${adapter.urlTemplate}`}. Runs from a ${site} tab with the user's cookies and returns JSON shaped like ${describeShape(adapter.responseShape)}.`,
          input: z.object(shape).strict(),
          annotations: { title: `${site} ${adapter.name}` },
          handler: async (args, ctx) => {
            const { page, ...rest } = args as { page: number } & Record<
              string,
              unknown
            >
            return await callAdapter(
              ctx.session,
              store(),
              page,
              site,
              adapter,
              rest,
            )
          },
        }),
      ]
    })
}

/** SERVER_TOOL_SET_FACTORIES entry: site_api plus one tool per saved adapter. */
export function createSiteApiToolsFactory(
  store: () => SiteApiStore = getSiteApiStore,
): (scope: ServerToolScope) => ToolDefinition[] {
  return () => [createSiteApiTool(store), ...createAdapterTools(store)]
}

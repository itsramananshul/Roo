import type { Cookie } from '@roo/cdp-protocol/domains/network'
import type { ProtocolApi } from '@roo/cdp-protocol/protocol-api'
import { z } from 'zod/v4'
import { defineTool, errorResult, textResult } from './framework'
import { wrapUntrusted } from './trust-boundary'

const STORAGE_TYPES = [
  'cookies',
  'local_storage',
  'indexeddb',
  'cache_storage',
  'service_workers',
  'file_systems',
  'websql',
  'shared_storage',
  'storage_buckets',
] as const

/** Upper bound on storage keys reported per area. */
const STORAGE_KEYS_MAX = 200
const VALUE_MAX_CHARS = 500

export interface CookieSummary {
  name: string
  domain: string
  path: string
  expires: string
  size: number
  httpOnly: boolean
  secure: boolean
  sameSite?: string
  partitioned: boolean
  value?: string
}

export function summarizeCookie(
  cookie: Cookie,
  showValues: boolean,
): CookieSummary {
  return {
    name: cookie.name,
    domain: cookie.domain,
    path: cookie.path,
    expires:
      cookie.session || cookie.expires <= 0
        ? 'session'
        : new Date(cookie.expires * 1000).toISOString(),
    size: cookie.size,
    httpOnly: cookie.httpOnly,
    secure: cookie.secure,
    ...(cookie.sameSite && { sameSite: cookie.sameSite }),
    partitioned: Boolean(cookie.partitionKey),
    ...(showValues && { value: clip(cookie.value) }),
  }
}

function clip(value: string): string {
  return value.length > VALUE_MAX_CHARS
    ? `${value.slice(0, VALUE_MAX_CHARS)}… (+${value.length - VALUE_MAX_CHARS})`
    : value
}

function formatCookie(cookie: CookieSummary): string {
  const flags = [
    cookie.httpOnly && 'HttpOnly',
    cookie.secure && 'Secure',
    cookie.sameSite && `SameSite=${cookie.sameSite}`,
    cookie.partitioned && 'Partitioned',
  ]
    .filter(Boolean)
    .join(' ')
  return `${cookie.name} domain=${cookie.domain} path=${cookie.path} expires=${cookie.expires} ${cookie.size}B${flags ? ` ${flags}` : ''}${
    cookie.value !== undefined ? ` value=${cookie.value}` : ''
  }`
}

async function deleteCookies(
  session: ProtocolApi,
  targets: readonly Cookie[],
): Promise<void> {
  for (const cookie of targets) {
    await session.Network.deleteCookies({
      name: cookie.name,
      domain: cookie.domain,
      path: cookie.path,
      ...(cookie.partitionKey && { partitionKey: cookie.partitionKey }),
    })
  }
}

/** Whether a cookie is sent to this host, on any path. */
function cookieReachesHost(cookie: Cookie, host: string): boolean {
  const domain = cookie.domain.toLowerCase()
  return domain.startsWith('.') ? `.${host}`.endsWith(domain) : domain === host
}

function storageExpression(showValues: boolean): string {
  return `(() => {
    const read = (name) => {
      try {
        const store = window[name];
        const keys = [];
        for (let i = 0; i < store.length && keys.length < ${STORAGE_KEYS_MAX}; i++) {
          const key = store.key(i);
          const value = store.getItem(key) ?? '';
          keys.push(${showValues} ? { key, length: value.length, value: value.slice(0, ${VALUE_MAX_CHARS}) } : { key, length: value.length });
        }
        return { count: store.length, keys };
      } catch (error) {
        return { error: String(error && error.message || error) };
      }
    };
    return { origin: location.origin, localStorage: read('localStorage'), sessionStorage: read('sessionStorage') };
  })()`
}

interface StorageArea {
  count?: number
  keys?: { key: string; length: number; value?: string }[]
  error?: string
}

function formatStorage(name: string, area: StorageArea): string {
  if (area.error) return `${name}: unavailable (${area.error})`
  const keys = area.keys ?? []
  const lines = keys.map(
    (item) =>
      `  ${item.key} (${item.length} chars)${item.value !== undefined ? ` = ${item.value}` : ''}`,
  )
  const more =
    (area.count ?? 0) > keys.length
      ? `\n  … ${(area.count ?? 0) - keys.length} more`
      : ''
  return `${name}: ${area.count ?? 0} keys${lines.length ? `\n${lines.join('\n')}` : ''}${more}`
}

export const cookies = defineTool({
  name: 'cookies',
  description:
    "Inspect or clear a page's site data. `list` shows cookies sent to the current page URL (name, domain, expiry, flags) plus localStorage/sessionStorage keys; values stay hidden unless showValues is true, which you should use only when the user explicitly asked to see values. `delete` removes cookies by name and/or domain. `clear_site_data` wipes stored data for an origin (default: the page's origin), which signs the user out of that site; use only when the user asked.",
  input: z
    .object({
      page: z.number().int().describe('Page id from `tabs`.'),
      action: z.enum(['list', 'delete', 'clear_site_data']).default('list'),
      showValues: z
        .boolean()
        .default(false)
        .describe('list: include values. Only when the user asked.'),
      name: z.string().min(1).optional().describe('delete: cookie name.'),
      domain: z
        .string()
        .min(1)
        .optional()
        .describe('delete: cookie domain, e.g. ".example.com".'),
      origin: z
        .string()
        .optional()
        .describe('clear_site_data: origin, defaults to the page origin.'),
      types: z
        .array(z.enum(STORAGE_TYPES))
        .min(1)
        .optional()
        .describe('clear_site_data: storage types (default all).'),
    })
    .strict(),
  annotations: {
    title: 'Cookies and site data',
    readOnlyHint: false,
    destructiveHint: true,
  },
  handler: async (args, ctx) => {
    const { session } = await ctx.session.pages.getSession(args.page)
    const info = await ctx.session.pages.refresh(args.page)
    const pageUrl = info?.url ?? ctx.session.pages.getInfo(args.page)?.url ?? ''
    if (!/^https?:/i.test(pageUrl)) {
      return errorResult(
        `cookies: page ${args.page} is not an http(s) page (${pageUrl || 'unknown url'}).`,
      )
    }

    if (args.action === 'list') {
      const { cookies: raw } = await session.Network.getCookies({
        urls: [pageUrl],
      })
      const list = raw.map((cookie) => summarizeCookie(cookie, args.showValues))
      const storage = await session.Runtime.evaluate({
        expression: storageExpression(args.showValues),
        returnByValue: true,
      })
      const areas = (storage.result?.value ?? {}) as {
        localStorage?: StorageArea
        sessionStorage?: StorageArea
      }
      const text = [
        `Cookies for ${pageUrl}: ${list.length}${args.showValues ? '' : ' (values hidden)'}`,
        ...list.map(formatCookie),
        formatStorage('localStorage', areas.localStorage ?? {}),
        formatStorage('sessionStorage', areas.sessionStorage ?? {}),
      ].join('\n')
      return textResult(wrapUntrusted(text, pageUrl), {
        page: args.page,
        url: pageUrl,
        cookies: list,
        localStorage: areas.localStorage ?? null,
        sessionStorage: areas.sessionStorage ?? null,
      })
    }

    if (args.action === 'delete') {
      if (!args.name && !args.domain) {
        return errorResult('cookies delete: give a name, a domain, or both.')
      }
      const { cookies: raw } = await session.Network.getCookies({
        urls: [pageUrl],
      })
      const domain = args.domain?.toLowerCase()
      const targets = raw.filter(
        (cookie) =>
          (!args.name || cookie.name === args.name) &&
          (!domain ||
            cookie.domain.toLowerCase() === domain ||
            cookie.domain.toLowerCase().replace(/^\./, '') ===
              domain.replace(/^\./, '')),
      )
      await deleteCookies(session, targets)
      return textResult(
        targets.length
          ? `Deleted ${targets.length} cookie(s): ${targets.map((c) => `${c.name}@${c.domain}`).join(', ')}`
          : 'No matching cookies for this page.',
        {
          page: args.page,
          deleted: targets.map((c) => ({ name: c.name, domain: c.domain })),
        },
      )
    }

    let origin: string
    try {
      origin = new URL(args.origin ?? pageUrl).origin
    } catch {
      return errorResult(
        `cookies clear_site_data: invalid origin ${args.origin}.`,
      )
    }
    const storageTypes = (args.types ?? ['all']).join(',')
    await session.Storage.clearDataForOrigin({ origin, storageTypes })
    if (!args.types || args.types.includes('cookies')) {
      // Chromium leaves cookies set for the whole domain (.example.com) here,
      // although they are sent to this origin and often hold the sign-in.
      const host = new URL(origin).hostname
      const { cookies: all } = await session.Storage.getCookies()
      await deleteCookies(
        session,
        all.filter((cookie) => cookieReachesHost(cookie, host)),
      )
    }
    return textResult(`Cleared ${storageTypes} site data for ${origin}.`, {
      page: args.page,
      origin,
      storageTypes,
    })
  },
})

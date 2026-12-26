import {
  APP_KEY_HEADER,
  APP_KEY_PATH,
  APP_KEY_REQUIRED,
} from '@roo/shared/constants/app-key'
import { getAgentServerUrl } from './helpers'

type Fetch = typeof globalThis.fetch

/**
 * Adds the app key to this page's reads from Roo's local server.
 *
 * Chrome sends no Origin on an extension page's GET, so the server cannot
 * tell Roo's pages from another extension's. A POST does carry it, so the key
 * is fetched with one. It goes only to Roo's own server: a redirect, which
 * fetch() would follow with the key, fails instead. The key is fetched again
 * once when the server restarted and made a new one.
 */
export function withAppKey(
  send: Fetch,
  serverUrl: () => Promise<string> = getAgentServerUrl,
): Fetch {
  let cached: { base: string; key: Promise<string | null> } | undefined

  const loadKey = async (base: string): Promise<string | null> => {
    try {
      const response = await send(`${base}${APP_KEY_PATH}`, { method: 'POST' })
      if (response.ok) return ((await response.json()) as { key: string }).key
    } catch {}
    // Not kept: the next read asks again.
    cached = undefined
    return null
  }
  const keyFor = (base: string) => {
    if (cached?.base !== base) cached = { base, key: loadKey(base) }
    return cached.key
  }

  const keyed = async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = input instanceof Request ? input : undefined
    const method = (init?.method ?? request?.method ?? 'GET').toUpperCase()
    const url = request?.url ?? String(input)
    if (method !== 'GET' || !url.startsWith('http://127.0.0.1:')) {
      return send(input, init)
    }
    const base = await serverUrl().catch(() => undefined)
    if (!base || !url.startsWith(`${base}/`)) return send(input, init)

    const attempt = (key: string | null) => {
      if (!key) return send(input, init)
      const headers = new Headers(init?.headers ?? request?.headers)
      headers.set(APP_KEY_HEADER, key)
      return send(input, { ...init, headers, redirect: 'error' })
    }
    const key = await keyFor(base)
    const response = await attempt(key)
    if (response.status !== 403) return response
    const refusal = await response
      .clone()
      .json()
      .catch(() => null)
    if (refusal?.code !== APP_KEY_REQUIRED) return response
    if ((await cached?.key) === key) cached = undefined
    return attempt(await keyFor(base))
  }
  return Object.assign(keyed, send) as Fetch
}

/** Call once per extension page or worker, before anything reads the server. */
export function installAppKey(): void {
  globalThis.fetch = withAppKey(globalThis.fetch.bind(globalThis))
}

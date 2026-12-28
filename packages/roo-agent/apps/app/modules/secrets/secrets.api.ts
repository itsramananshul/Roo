import { resolveAgentServerUrl } from '@/modules/browser/agent-server-url.helpers'

/**
 * REST client for /secrets (apps/server/src/api/routes/secrets.ts):
 * two-factor keys for the opt-in totp_fill tool and the site sessions agents
 * saved with storage_state. Keys and session contents are sent in but never
 * come back; responses carry sites, labels, origins and counts.
 */

export interface TotpEntry {
  id: string
  site: string
  label?: string
  digits: number
  period: number
  createdAt: number
  lastUsedAt?: number
}

export interface TotpSettings {
  enabled: boolean
  entries: TotpEntry[]
  /** Damaged key files the server found, which are kept for the user. */
  damagedFiles?: string[]
  /** Healthy files that only the lost encryption key opens. */
  lockedFiles?: string[]
  /** Why nothing saved here can be opened now; the files themselves are fine. */
  keyProblem?: { reason: 'missing' | 'damaged'; message: string }
}

export interface SavedSession {
  id: string
  name: string
  origin: string
  createdAt: number
  cookieCount: number
  localStorageCount: number
  sessionStorageCount: number
}

async function secretsRequest<T>(path: string, init?: RequestInit): Promise<T> {
  const base = await resolveAgentServerUrl()
  const response = await fetch(`${base}/secrets${path}`, {
    cache: 'no-store',
    ...init,
    headers: init?.body
      ? { 'content-type': 'application/json', ...init.headers }
      : init?.headers,
  })
  if (!response.ok) {
    let message = `Request failed (${response.status})`
    try {
      // A route's own refusal is a text, an unexpected failure an object.
      const { error } = (await response.json()) as {
        error?: string | { message?: string }
      }
      message = (typeof error === 'string' ? error : error?.message) || message
    } catch {}
    throw new Error(message)
  }
  return (await response.json()) as T
}

export function getTotpSettings(): Promise<TotpSettings> {
  return secretsRequest('/totp')
}

export function setTotpEnabled(enabled: boolean): Promise<TotpSettings> {
  return secretsRequest('/totp/settings', {
    method: 'PUT',
    body: JSON.stringify({ enabled }),
  })
}

export async function addTotpKey(input: {
  site: string
  key: string
  label?: string
}): Promise<TotpSettings> {
  const result = await secretsRequest<{ settings: TotpSettings }>('/totp', {
    method: 'POST',
    body: JSON.stringify(input),
  })
  return result.settings
}

export function deleteTotpKey(id: string): Promise<TotpSettings> {
  return secretsRequest(`/totp/${encodeURIComponent(id)}`, { method: 'DELETE' })
}

export async function getSavedSessions(): Promise<SavedSession[]> {
  return (await secretsRequest<{ states: SavedSession[] }>('/storage-states'))
    .states
}

export async function deleteSavedSession(id: string): Promise<SavedSession[]> {
  return (
    await secretsRequest<{ states: SavedSession[] }>(
      `/storage-states/${encodeURIComponent(id)}`,
      { method: 'DELETE' },
    )
  ).states
}

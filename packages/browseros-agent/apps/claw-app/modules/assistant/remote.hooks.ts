/**
 * @license
 * Copyright 2026 BrowserOS
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { resolveApiBaseUrl } from '@/modules/api/client'

export type { RemoteStatus } from './assistant.types'

import type { RemoteStatus } from './assistant.types'

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const base = await resolveApiBaseUrl()
  const response = await fetch(`${base}${path}`, {
    ...init,
    headers: { 'content-type': 'application/json', ...(init?.headers ?? {}) },
  })
  if (!response.ok) {
    let message = `Request failed (${response.status})`
    try {
      const body = (await response.json()) as { error?: { message?: string } }
      message = body.error?.message ?? message
    } catch {}
    throw new Error(message)
  }
  if (response.status === 204) return undefined as T
  const body = (await response.json()) as { data: T }
  return body.data
}

export const remoteApi = {
  status: () => request<RemoteStatus>('/api/v1/remote/status'),
  pairingCode: () =>
    request<{ code: string; expiresAt: number }>('/api/v1/remote/pairing', {
      method: 'POST',
    }),
  revoke: (id: string) =>
    request<void>(`/api/v1/remote/devices/${id}`, { method: 'DELETE' }),
}

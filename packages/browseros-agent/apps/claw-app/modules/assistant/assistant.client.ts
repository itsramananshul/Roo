/**
 * @license
 * Copyright 2026 BrowserOS
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { resolveApiBaseUrl } from '@/modules/api/client'
import type {
  AssistantMessage,
  AssistantModel,
  AssistantModelRef,
  AssistantSession,
  AssistantSettings,
  AssistantStreamEvent,
  PermissionDecision,
  PermissionRequest,
} from './assistant.types'

interface Envelope<T> {
  data: T
}

export class AssistantApiError extends Error {
  readonly status: number

  constructor(status: number, message: string) {
    super(message)
    this.name = 'AssistantApiError'
    this.status = status
  }
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const base = await resolveApiBaseUrl()
  const response = await fetch(`${base}${path}`, {
    ...init,
    headers: {
      'content-type': 'application/json',
      ...(init?.headers ?? {}),
    },
  })
  if (!response.ok) {
    let message = `Request failed (${response.status})`
    try {
      const body = (await response.json()) as {
        error?: { message?: string }
        message?: string
      }
      message = body.error?.message ?? body.message ?? message
    } catch {
      // Non-JSON error body: keep the status message.
    }
    throw new AssistantApiError(response.status, message)
  }
  if (response.status === 204) return undefined as T
  const body = (await response.json()) as Envelope<T>
  return body.data
}

export const assistantApi = {
  settings: (): Promise<AssistantSettings> =>
    request('/api/v1/assistant/settings'),

  updateSettings: (settings: AssistantSettings): Promise<AssistantSettings> =>
    request('/api/v1/assistant/settings', {
      method: 'PUT',
      body: JSON.stringify(settings),
    }),

  models: (): Promise<AssistantModel[]> => request('/api/v1/assistant/models'),

  sessions: (search?: string, limit = 50): Promise<AssistantSession[]> => {
    const params = new URLSearchParams({ limit: String(limit) })
    if (search?.trim()) params.set('search', search.trim())
    return request(`/api/v1/assistant/sessions?${params.toString()}`)
  },

  createSession: (input: {
    title?: string
    mode?: 'ask' | 'agent'
    model?: AssistantModelRef | null
  }): Promise<AssistantSession> =>
    request('/api/v1/assistant/sessions', {
      method: 'POST',
      body: JSON.stringify(input),
    }),

  session: (id: string): Promise<AssistantSession> =>
    request(`/api/v1/assistant/sessions/${id}`),

  renameSession: (id: string, title: string): Promise<unknown> =>
    request(`/api/v1/assistant/sessions/${id}`, {
      method: 'PATCH',
      body: JSON.stringify({ title }),
    }),

  deleteSession: (id: string): Promise<void> =>
    request(`/api/v1/assistant/sessions/${id}`, { method: 'DELETE' }),

  messages: (id: string): Promise<AssistantMessage[]> =>
    request(`/api/v1/assistant/sessions/${id}/messages`),

  sendMessage: (id: string, text: string): Promise<unknown> =>
    request(`/api/v1/assistant/sessions/${id}/messages`, {
      method: 'POST',
      body: JSON.stringify({ text }),
    }),

  interrupt: (id: string): Promise<unknown> =>
    request(`/api/v1/assistant/sessions/${id}/interrupt`, { method: 'POST' }),

  selectModel: (id: string, model: AssistantModelRef): Promise<void> =>
    request(`/api/v1/assistant/sessions/${id}/model`, {
      method: 'POST',
      body: JSON.stringify({ model }),
    }),

  selectAgent: (id: string, agent: string): Promise<void> =>
    request(`/api/v1/assistant/sessions/${id}/agent`, {
      method: 'POST',
      body: JSON.stringify({ agent }),
    }),

  permissions: (): Promise<PermissionRequest[]> =>
    request('/api/v1/assistant/permissions'),

  replyPermission: (
    sessionId: string,
    requestId: string,
    decision: PermissionDecision,
  ): Promise<void> =>
    request(
      `/api/v1/assistant/sessions/${sessionId}/permissions/${requestId}/reply`,
      { method: 'POST', body: JSON.stringify({ decision }) },
    ),
}

/**
 * Subscribes to a session's SSE stream and invokes `onEvent` for every event.
 * Resolves when the stream ends or `signal` aborts.
 */
export async function streamAssistantEvents(
  sessionId: string,
  onEvent: (event: AssistantStreamEvent) => void,
  signal: AbortSignal,
): Promise<void> {
  const base = await resolveApiBaseUrl()
  const response = await fetch(
    `${base}/api/v1/assistant/sessions/${sessionId}/events`,
    { headers: { accept: 'text/event-stream' }, signal },
  )
  if (!response.ok || !response.body) {
    throw new AssistantApiError(
      response.status,
      `Event stream failed (${response.status})`,
    )
  }

  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''

  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    buffer += decoder.decode(value, { stream: true })

    let boundary = buffer.indexOf('\n\n')
    while (boundary !== -1) {
      const chunk = buffer.slice(0, boundary)
      buffer = buffer.slice(boundary + 2)
      const data = chunk
        .split('\n')
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5).trimStart())
        .join('\n')
      if (data) {
        try {
          onEvent(JSON.parse(data) as AssistantStreamEvent)
        } catch {
          // Ignore malformed data lines; the stream itself stays usable.
        }
      }
      boundary = buffer.indexOf('\n\n')
    }
  }
}

/**
 * @license
 * Copyright 2026 BrowserOS
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Agent and task control-plane calls. DTOs come from the generated
 * `@browseros/claw-api` contract via `assistant.types`.
 */

import { resolveApiBaseUrl } from '@/modules/api/client'
import type {
  AgentRecord,
  AssistantModelRef,
  TaskRecord,
} from './assistant.types'

export type {
  AgentActivity,
  AgentRecord,
  AgentStatus,
  TaskRecord,
  TaskStatus,
} from './assistant.types'

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const base = await resolveApiBaseUrl()
  const response = await fetch(`${base}${path}`, {
    ...init,
    headers: { 'content-type': 'application/json', ...(init?.headers ?? {}) },
  })
  if (!response.ok) {
    let message = `Request failed (${response.status})`
    try {
      const body = (await response.json()) as {
        error?: { message?: string }
      }
      message = body.error?.message ?? message
    } catch {
      // keep the status message
    }
    throw new Error(message)
  }
  if (response.status === 204) return undefined as T
  const body = (await response.json()) as { data: T }
  return body.data
}

export const agentsApi = {
  startTask: (
    prompt: string,
    model?: AssistantModelRef | null,
    maxAgents?: number,
  ) =>
    request<TaskRecord>('/api/v1/assistant/tasks', {
      method: 'POST',
      body: JSON.stringify({ prompt, model: model ?? undefined, maxAgents }),
    }),

  task: (id: string) => request<TaskRecord>(`/api/v1/assistant/tasks/${id}`),

  taskAgents: (id: string) =>
    request<AgentRecord[]>(`/api/v1/assistant/tasks/${id}/agents`),

  tasks: () => request<TaskRecord[]>('/api/v1/assistant/tasks'),

  agents: () => request<AgentRecord[]>('/api/v1/assistant/agents'),

  agent: (id: string) => request<AgentRecord>(`/api/v1/assistant/agents/${id}`),

  cancelAgent: (id: string) =>
    request<unknown>(`/api/v1/assistant/agents/${id}/cancel`, {
      method: 'POST',
    }),
}

/**
 * @license
 * Copyright 2026 BrowserOS
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { resolveApiBaseUrl } from '@/modules/api/client'

export type { MemoryItem, NewMemory } from './assistant.types'

import type { MemoryItem, NewMemory } from './assistant.types'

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
    } catch {
      // keep status message
    }
    throw new Error(message)
  }
  if (response.status === 204) return undefined as T
  const body = (await response.json()) as { data: T }
  return body.data
}

const KEY = ['assistant', 'memory'] as const

export function useMemory(query: string) {
  return useQuery({
    queryKey: [...KEY, query],
    queryFn: () => {
      const params = new URLSearchParams({ limit: '200' })
      if (query.trim()) params.set('q', query.trim())
      return request<MemoryItem[]>(`/api/v1/assistant/memory?${params}`)
    },
  })
}

export function useAddMemory() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (item: NewMemory) =>
      request<MemoryItem>('/api/v1/assistant/memory', {
        method: 'POST',
        body: JSON.stringify(item),
      }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: KEY }),
  })
}

export function useUpdateMemory() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: ({ id, content }: { id: string; content: string }) =>
      request<unknown>(`/api/v1/assistant/memory/${id}`, {
        method: 'PUT',
        body: JSON.stringify({ content }),
      }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: KEY }),
  })
}

export function useDeleteMemory() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (id: string) =>
      request<void>(`/api/v1/assistant/memory/${id}`, { method: 'DELETE' }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: KEY }),
  })
}

export async function exportMemory(): Promise<MemoryItem[]> {
  return request<MemoryItem[]>('/api/v1/assistant/memory/export')
}

export async function importMemory(items: NewMemory[]): Promise<MemoryItem[]> {
  return request<MemoryItem[]>('/api/v1/assistant/memory/import', {
    method: 'POST',
    body: JSON.stringify({ items }),
  })
}

/**
 * @license
 * Copyright 2026 BrowserOS
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { assistantApi } from './assistant.client'
import type { AssistantSettings } from './assistant.types'

const MODELS_KEY = ['assistant', 'models'] as const
const SETTINGS_KEY = ['assistant', 'settings'] as const
const SESSIONS_KEY = ['assistant', 'sessions'] as const
const PERMISSIONS_KEY = ['assistant', 'permissions'] as const

export function useAssistantModels() {
  return useQuery({
    queryKey: MODELS_KEY,
    queryFn: () => assistantApi.models(),
    // The OpenCode catalog can be empty for a few seconds after startup while
    // providers warm up. Keep retrying while it is empty, then settle.
    retry: (failureCount, _error) => failureCount < 4,
    refetchInterval: (query) => {
      const models = query.state.data
      if (!models) return false
      return models.length === 0 ? 2000 : false
    },
  })
}

export function useAssistantSettings() {
  return useQuery({
    queryKey: SETTINGS_KEY,
    queryFn: () => assistantApi.settings(),
  })
}

export function useSaveAssistantSettings() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (settings: AssistantSettings) =>
      assistantApi.updateSettings(settings),
    onSuccess: (settings) => {
      queryClient.setQueryData(SETTINGS_KEY, settings)
      // Free-only changes can restart the runtime and reset the model catalog.
      void queryClient.invalidateQueries({ queryKey: MODELS_KEY })
    },
  })
}

export function useAssistantSessions(search: string) {
  return useQuery({
    queryKey: [...SESSIONS_KEY, search],
    queryFn: () => assistantApi.sessions(search),
    refetchInterval: 15_000,
  })
}

export function useAssistantMessages(sessionId: string | null) {
  return useQuery({
    queryKey: ['assistant', 'messages', sessionId],
    queryFn: () => assistantApi.messages(sessionId as string),
    enabled: Boolean(sessionId),
  })
}

export function usePendingPermissions() {
  return useQuery({
    queryKey: PERMISSIONS_KEY,
    queryFn: () => assistantApi.permissions(),
    refetchInterval: 4000,
  })
}

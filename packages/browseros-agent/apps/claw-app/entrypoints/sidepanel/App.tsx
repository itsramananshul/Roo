/**
 * @license
 * Copyright 2026 BrowserOS
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * The assistant side panel: the same conversation engine and components as the
 * full workspace, sized for the browser's side panel.
 */

import { useQuery, useQueryClient } from '@tanstack/react-query'
import { ChevronDown, MessageSquarePlus } from 'lucide-react'
import { useEffect, useState } from 'react'
import { AssistantChat } from '@/components/assistant/AssistantChat'
import { Button } from '@/components/ui/button'
import { assistantApi } from '@/modules/assistant/assistant.client'
import {
  useAssistantModels,
  useAssistantSessions,
  useAssistantSettings,
} from '@/modules/assistant/assistant.hooks'
import type {
  AssistantMode,
  AssistantModelRef,
  AssistantSession,
} from '@/modules/assistant/assistant.types'

const ACTIVE_SESSION_KEY = 'browseros.assistant.activeSession'

export function App() {
  const queryClient = useQueryClient()
  const [sessionId, setSessionId] = useState<string | null>(null)
  const [pendingPrompt, setPendingPrompt] = useState<string | null>(null)
  const [creating, setCreating] = useState(false)
  const [pickerOpen, setPickerOpen] = useState(false)

  const sessions = useAssistantSessions('')
  const models = useAssistantModels()
  const settings = useAssistantSettings()

  useEffect(() => {
    const saved = localStorage.getItem(ACTIVE_SESSION_KEY)
    if (saved) setSessionId(saved)
  }, [])

  useEffect(() => {
    if (sessionId) localStorage.setItem(ACTIVE_SESSION_KEY, sessionId)
    else localStorage.removeItem(ACTIVE_SESSION_KEY)
  }, [sessionId])

  const sessionQuery = useQuery({
    queryKey: ['assistant', 'session', sessionId],
    queryFn: () => assistantApi.session(sessionId as string),
    enabled: Boolean(sessionId),
  })

  const session: AssistantSession | null =
    sessions.data?.find((item) => item.id === sessionId) ??
    sessionQuery.data ??
    null

  const createSession = async (
    nextMode: AssistantMode,
    model: AssistantModelRef | null,
    prompt: string,
  ) => {
    setCreating(true)
    try {
      const created = await assistantApi.createSession({
        title: prompt.trim().split('\n')[0].slice(0, 80) || undefined,
        mode: nextMode,
        model,
      })
      setPendingPrompt(prompt)
      setSessionId(created.id)
      await queryClient.invalidateQueries({
        queryKey: ['assistant', 'sessions'],
      })
    } finally {
      setCreating(false)
    }
  }

  return (
    <div className="flex h-dvh min-h-0 flex-col bg-background">
      <header className="flex items-center gap-2 border-border border-b px-2 py-1.5">
        <Button
          variant="ghost"
          size="sm"
          className="min-w-0 flex-1 justify-start"
          onClick={() => setPickerOpen((open) => !open)}
        >
          <span className="truncate text-[13px]">
            {session?.title || 'New conversation'}
          </span>
          <ChevronDown aria-hidden className="ml-auto size-3.5 opacity-60" />
        </Button>
        <Button
          variant="outline"
          size="icon-sm"
          aria-label="New conversation"
          onClick={() => {
            setSessionId(null)
            setPendingPrompt(null)
          }}
        >
          <MessageSquarePlus aria-hidden />
        </Button>
      </header>

      {pickerOpen ? (
        <div className="max-h-64 overflow-y-auto border-border border-b p-1">
          {(sessions.data ?? []).length === 0 ? (
            <p className="px-2 py-2 text-ink-2 text-xs">
              No conversations yet.
            </p>
          ) : (
            (sessions.data ?? []).map((item) => (
              <button
                key={item.id}
                type="button"
                className="block w-full truncate rounded px-2 py-1.5 text-left text-[13px] hover:bg-muted"
                onClick={() => {
                  setSessionId(item.id)
                  setPickerOpen(false)
                }}
              >
                {item.title || 'New conversation'}
              </button>
            ))
          )}
        </div>
      ) : null}

      <div className="min-h-0 flex-1">
        <AssistantChat
          session={
            session ??
            (sessionId ? ({ id: sessionId } as AssistantSession) : null)
          }
          models={models.data ?? []}
          settingsFreeOnly={settings.data?.freeOnly ?? false}
          defaultModel={settings.data?.defaultModel ?? null}
          creating={creating}
          onCreateSession={createSession}
          initialPrompt={pendingPrompt}
          onInitialPromptConsumed={() => setPendingPrompt(null)}
          compact
        />
      </div>
    </div>
  )
}

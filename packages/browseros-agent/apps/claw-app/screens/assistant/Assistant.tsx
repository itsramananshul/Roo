/**
 * @license
 * Copyright 2026 BrowserOS
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { useQuery, useQueryClient } from '@tanstack/react-query'
import {
  Loader2,
  MessageSquarePlus,
  MoreHorizontal,
  Search,
  Trash2,
  UserRound,
} from 'lucide-react'
import { useDeferredValue, useEffect, useMemo, useState } from 'react'
import { useNavigate, useParams } from 'react-router'
import { AssistantChat } from '@/components/assistant/AssistantChat'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { cn } from '@/lib/utils'
import { agentsApi } from '@/modules/assistant/agents.client'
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

function relativeTime(value?: number | null): string {
  if (!value) return ''
  const delta = Date.now() - value
  const minutes = Math.round(delta / 60_000)
  if (minutes < 1) return 'now'
  if (minutes < 60) return `${minutes}m`
  const hours = Math.round(minutes / 60)
  if (hours < 24) return `${hours}h`
  const days = Math.round(hours / 24)
  return `${days}d`
}

function SessionRow({
  session,
  active,
  onSelect,
  onRename,
  onDelete,
}: {
  session: AssistantSession
  active: boolean
  onSelect: () => void
  onRename: (title: string) => Promise<void>
  onDelete: () => Promise<void>
}) {
  const [menuOpen, setMenuOpen] = useState(false)
  const [renaming, setRenaming] = useState(false)
  const [title, setTitle] = useState(session.title ?? 'New conversation')

  useEffect(() => {
    setTitle(session.title ?? 'New conversation')
  }, [session.title])

  if (renaming) {
    return (
      <div className="px-1 py-1">
        <Input
          autoFocus
          value={title}
          onChange={(event) => setTitle(event.target.value)}
          onBlur={() => {
            const next = title.trim()
            setRenaming(false)
            if (next && next !== session.title) void onRename(next)
          }}
          onKeyDown={(event) => {
            if (event.key === 'Enter') event.currentTarget.blur()
            if (event.key === 'Escape') {
              setTitle(session.title ?? 'New conversation')
              setRenaming(false)
            }
          }}
          className="h-8"
        />
      </div>
    )
  }

  return (
    <div
      className={cn(
        'group relative flex items-center gap-2 rounded-md pr-1 transition-colors',
        active ? 'bg-muted' : 'hover:bg-muted/60',
      )}
    >
      <button
        type="button"
        onClick={onSelect}
        className="flex min-w-0 flex-1 items-start gap-2 px-2.5 py-2 text-left"
      >
        <MessageSquarePlus
          aria-hidden
          className={cn(
            'mt-0.5 size-3.5 shrink-0',
            active ? 'text-primary' : 'text-ink-2',
          )}
        />
        <span className="min-w-0 flex-1">
          <span className="block truncate font-medium text-[13px]">
            {session.title || 'New conversation'}
          </span>
          <span className="block truncate text-[11px] text-ink-2">
            {session.model ? `${session.model.id.split('/').pop()} · ` : ''}
            {relativeTime(session.updated ?? session.created)}
          </span>
        </span>
      </button>
      <Button
        variant="ghost"
        size="icon-xs"
        aria-label="Conversation actions"
        className="opacity-0 transition-opacity focus-visible:opacity-100 group-hover:opacity-100"
        onClick={() => setMenuOpen((open) => !open)}
      >
        <MoreHorizontal aria-hidden />
      </Button>
      {menuOpen ? (
        <div className="absolute top-8 right-1 z-20 w-40 rounded-md border border-border bg-popover p-1 shadow-md">
          <button
            type="button"
            className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-xs hover:bg-muted"
            onClick={() => {
              setMenuOpen(false)
              setRenaming(true)
            }}
          >
            Rename
          </button>
          <button
            type="button"
            className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-destructive text-xs hover:bg-destructive/10"
            onClick={() => {
              setMenuOpen(false)
              void onDelete()
            }}
          >
            <Trash2 aria-hidden className="size-3.5" />
            Delete
          </button>
        </div>
      ) : null}
    </div>
  )
}

export function Assistant() {
  const { sessionId } = useParams<{ sessionId: string }>()
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const [search, setSearch] = useState('')
  const deferredSearch = useDeferredValue(search)
  const sessions = useAssistantSessions(deferredSearch)
  const models = useAssistantModels()
  const settings = useAssistantSettings()
  const [pendingPrompt, setPendingPrompt] = useState<string | null>(null)
  const [creating, setCreating] = useState(false)

  const sessionQuery = useQuery({
    queryKey: ['assistant', 'session', sessionId],
    queryFn: () => assistantApi.session(sessionId as string),
    enabled: Boolean(sessionId),
  })

  const session: AssistantSession | null = useMemo(() => {
    const fromList = sessions.data?.find((item) => item.id === sessionId)
    return fromList ?? sessionQuery.data ?? null
  }, [sessions.data, sessionId, sessionQuery.data])

  useEffect(() => {
    if (!sessionId) setPendingPrompt(null)
  }, [sessionId])

  const createSession = async (
    nextMode: AssistantMode,
    model: AssistantModelRef | null,
    prompt: string,
  ) => {
    setCreating(true)
    try {
      const title = prompt.trim().split('\n')[0].slice(0, 80) || undefined
      const created = await assistantApi.createSession({
        title,
        mode: nextMode,
        model,
      })
      setPendingPrompt(prompt)
      await queryClient.invalidateQueries({
        queryKey: ['assistant', 'sessions'],
      })
      navigate(`/assistant/${created.id}`)
    } finally {
      setCreating(false)
    }
  }

  const rename = async (target: AssistantSession, title: string) => {
    await assistantApi.renameSession(target.id, title)
    await queryClient.invalidateQueries({ queryKey: ['assistant', 'sessions'] })
    await queryClient.invalidateQueries({
      queryKey: ['assistant', 'session', target.id],
    })
  }

  const remove = async (target: AssistantSession) => {
    if (
      !window.confirm(
        `Delete "${target.title || 'this conversation'}"? This cannot be undone.`,
      )
    ) {
      return
    }
    await assistantApi.deleteSession(target.id)
    await queryClient.invalidateQueries({ queryKey: ['assistant', 'sessions'] })
    if (target.id === sessionId) navigate('/assistant')
  }

  const sessionsList = sessions.data ?? []

  return (
    <div className="mx-auto flex h-[calc(100dvh-1px)] w-full max-w-[1360px] overflow-hidden">
      <aside className="hidden w-[264px] shrink-0 flex-col border-border border-r md:flex">
        <div className="flex items-center gap-2 px-3 py-3">
          <h1 className="font-extrabold text-[17px] text-cyanotype-ink tracking-[-0.02em]">
            Assistant
          </h1>
          <Button
            variant="outline"
            size="icon-sm"
            className="ml-auto"
            aria-label="New conversation"
            onClick={() => navigate('/assistant')}
          >
            <MessageSquarePlus aria-hidden />
          </Button>
        </div>
        <div className="px-3 pb-2">
          <div className="relative">
            <Search
              aria-hidden
              className="pointer-events-none absolute top-2 left-2 size-4 text-ink-2"
            />
            <Input
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              placeholder="Search conversations"
              className="h-8 pl-8"
            />
          </div>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-3">
          {sessions.isLoading ? (
            <div className="flex items-center gap-2 px-2 py-3 text-ink-2 text-xs">
              <Loader2 aria-hidden className="size-3.5 animate-spin" />
              Loading conversations…
            </div>
          ) : sessionsList.length === 0 ? (
            <p className="px-2 py-3 text-ink-2 text-xs">
              {deferredSearch
                ? 'No conversations match that search.'
                : 'No conversations yet. Start one on the right.'}
            </p>
          ) : (
            <div className="flex flex-col gap-0.5">
              {sessionsList.map((item) => (
                <SessionRow
                  key={item.id}
                  session={item}
                  active={item.id === sessionId}
                  onSelect={() => navigate(`/assistant/${item.id}`)}
                  onRename={(title) => rename(item, title)}
                  onDelete={() => remove(item)}
                />
              ))}
            </div>
          )}
        </div>
        <div className="border-border border-t px-3 py-2 text-[11px] text-ink-2">
          <UserRound aria-hidden className="mr-1 inline size-3" />
          Stored locally on this computer
        </div>
      </aside>

      <section className="flex min-w-0 flex-1 flex-col">
        <div className="flex items-center gap-2 border-border border-b px-3 py-2 md:hidden">
          <MessageSquarePlus aria-hidden className="size-4 text-primary" />
          <select
            aria-label="Conversation"
            value={sessionId ?? ''}
            onChange={(event) => {
              const value = event.target.value
              navigate(value ? `/assistant/${value}` : '/assistant')
            }}
            className="h-8 min-w-0 flex-1 rounded-md border border-border bg-background px-2 text-sm"
          >
            <option value="">New conversation</option>
            {sessionsList.map((item) => (
              <option key={item.id} value={item.id}>
                {item.title || 'New conversation'}
              </option>
            ))}
          </select>
          <Button
            variant="outline"
            size="sm"
            onClick={() => navigate('/assistant')}
          >
            New
          </Button>
        </div>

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
            onDelegate={async (prompt) => {
              const task = await agentsApi.startTask(prompt)
              navigate(`/assistant/tasks/${task.id}`)
            }}
            initialPrompt={pendingPrompt}
            onInitialPromptConsumed={() => setPendingPrompt(null)}
          />
        </div>
      </section>
    </div>
  )
}

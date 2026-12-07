/**
 * @license
 * Copyright 2026 BrowserOS
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Client-side conversation state for one assistant session. The server (and
 * OpenCode behind it) is authoritative; this hook keeps a live view while the
 * response streams and reconciles with server history when a turn finishes.
 */

import { useQueryClient } from '@tanstack/react-query'
import { useCallback, useEffect, useRef, useState } from 'react'
import {
  AssistantApiError,
  assistantApi,
  streamAssistantEvents,
} from './assistant.client'
import type {
  AssistantMessage,
  AssistantToolCall,
  PermissionRequest,
} from './assistant.types'

export type ConversationStatus = 'idle' | 'sending' | 'streaming' | 'error'

interface LiveTool extends AssistantToolCall {
  startedAt: number
}

export function useAssistantConversation(sessionId: string | null) {
  const queryClient = useQueryClient()
  const [messages, setMessages] = useState<AssistantMessage[]>([])
  const [optimistic, setOptimistic] = useState<AssistantMessage[]>([])
  const [liveText, setLiveText] = useState('')
  const [liveReasoning, setLiveReasoning] = useState('')
  const [liveTools, setLiveTools] = useState<LiveTool[]>([])
  const [status, setStatus] = useState<ConversationStatus>('idle')
  const [error, setError] = useState<string | null>(null)
  const [permissions, setPermissions] = useState<PermissionRequest[]>([])
  const streamRef = useRef<AbortController | null>(null)
  const activeSession = useRef<string | null>(null)

  const load = useCallback(async (id: string) => {
    try {
      const history = await assistantApi.messages(id)
      // Ignore a response for a session the user already navigated away from.
      if (activeSession.current === id) setMessages(history)
    } catch (err) {
      if (activeSession.current === id) {
        setError(err instanceof Error ? err.message : String(err))
      }
    }
  }, [])

  useEffect(() => {
    activeSession.current = sessionId
    streamRef.current?.abort()
    streamRef.current = null
    setMessages([])
    setOptimistic([])
    setLiveText('')
    setLiveReasoning('')
    setLiveTools([])
    setPermissions([])
    setError(null)
    setStatus('idle')
    if (sessionId) {
      void load(sessionId)
      assistantApi
        .permissions()
        .then((all) =>
          setPermissions(all.filter((p) => p.sessionID === sessionId)),
        )
        .catch(() => {})
    }
  }, [sessionId, load])

  useEffect(() => {
    return () => streamRef.current?.abort()
  }, [])

  const finish = useCallback(
    async (id: string) => {
      setLiveText('')
      setLiveReasoning('')
      setLiveTools([])
      setStatus('idle')
      await load(id)
      void queryClient.invalidateQueries({
        queryKey: ['assistant', 'sessions'],
      })
      void queryClient.invalidateQueries({
        queryKey: ['assistant', 'permissions'],
      })
    },
    [load, queryClient],
  )

  const send = useCallback(
    async (text: string): Promise<boolean> => {
      const id = activeSession.current
      const trimmed = text.trim()
      if (!id || !trimmed || status === 'sending' || status === 'streaming') {
        return false
      }
      setError(null)
      setStatus('sending')
      setLiveText('')
      setLiveReasoning('')
      setLiveTools([])

      const optimisticMessage: AssistantMessage = {
        id: `local_${Date.now()}`,
        role: 'user',
        created: Date.now(),
        text: trimmed,
        reasoning: '',
        tools: [],
        costUsd: 0,
        tokens: {
          input: 0,
          output: 0,
          reasoning: 0,
          cacheRead: 0,
          cacheWrite: 0,
        },
      }
      setOptimistic([optimisticMessage])

      const controller = new AbortController()
      streamRef.current?.abort()
      streamRef.current = controller

      const streamPromise = streamAssistantEvents(
        id,
        (event) => {
          switch (event.type) {
            case 'text_started':
              setStatus('streaming')
              break
            case 'text_delta':
              setStatus('streaming')
              setLiveText((current) => current + event.delta)
              break
            case 'reasoning_started':
              setStatus('streaming')
              break
            case 'reasoning_delta':
              setLiveReasoning((current) => current + event.delta)
              break
            case 'tool_called':
              setLiveTools((tools) => [
                ...tools,
                {
                  id: `${event.tool_name ?? 'tool'}_${tools.length}`,
                  name: event.tool_name ?? 'tool',
                  status: 'running',
                  input: event.input as string | undefined,
                  startedAt: Date.now(),
                },
              ])
              break
            case 'tool_result':
              setLiveTools((tools) => {
                const index = [...tools]
                  .reverse()
                  .findIndex((tool) => tool.name === event.tool_name)
                if (index === -1) return tools
                const realIndex = tools.length - 1 - index
                const next = [...tools]
                next[realIndex] = {
                  ...next[realIndex],
                  status: event.error ? 'failed' : 'completed',
                  output:
                    typeof event.output === 'string'
                      ? event.output
                      : event.output
                        ? JSON.stringify(event.output)
                        : null,
                  error: event.error ?? null,
                }
                return next
              })
              break
            case 'permission_asked':
              void assistantApi
                .permissions()
                .then((all) =>
                  setPermissions(all.filter((p) => p.sessionID === id)),
                )
                .catch(() => {})
              break
            case 'completed':
            case 'interrupted':
              void finish(id)
              break
            case 'failed':
              setError(event.error)
              setStatus('error')
              void finish(id)
              break
            default:
              break
          }
        },
        controller.signal,
      ).catch((err) => {
        if (controller.signal.aborted) return
        setError(err instanceof Error ? err.message : String(err))
        setStatus('error')
      })

      // Let the SSE subscription reach OpenCode before queuing the prompt.
      // The backend establishes the upstream stream when this fetch returns.
      await new Promise((resolve) => setTimeout(resolve, 250))

      try {
        await assistantApi.sendMessage(id, trimmed)
        setStatus('streaming')
      } catch (err) {
        controller.abort()
        setStatus('error')
        setError(
          err instanceof AssistantApiError || err instanceof Error
            ? err.message
            : String(err),
        )
      }
      void streamPromise
      return true
    },
    [finish, status],
  )

  const stop = useCallback(async () => {
    const id = activeSession.current
    streamRef.current?.abort()
    streamRef.current = null
    setStatus('idle')
    setLiveText('')
    setLiveReasoning('')
    setLiveTools([])
    if (id) {
      try {
        await assistantApi.interrupt(id)
      } catch {
        // The turn may already have ended; history is the source of truth.
      }
      await load(id)
    }
  }, [load])

  const respondToPermission = useCallback(
    async (
      request: PermissionRequest,
      decision: 'once' | 'always' | 'reject',
    ) => {
      await assistantApi.replyPermission(
        request.sessionID,
        request.id,
        decision,
      )
      setPermissions((current) => current.filter((p) => p.id !== request.id))
      void queryClient.invalidateQueries({
        queryKey: ['assistant', 'permissions'],
      })
    },
    [queryClient],
  )

  const busy = status === 'sending' || status === 'streaming'

  return {
    messages,
    optimistic,
    liveText,
    liveReasoning,
    liveTools,
    status,
    busy,
    error,
    permissions,
    send,
    stop,
    reload: () => (sessionId ? load(sessionId) : Promise.resolve()),
    respondToPermission,
  }
}

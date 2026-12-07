/**
 * @license
 * Copyright 2026 BrowserOS
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import {
  Check,
  ChevronDown,
  CircleAlert,
  Globe,
  Loader2,
  Pencil,
  RotateCcw,
  Search,
  Send,
  ShieldCheck,
  Sparkles,
  Square,
  Users,
  Wrench,
} from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { MessageResponse } from '@/components/ai-elements/message'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from '@/components/ui/popover'
import { Textarea } from '@/components/ui/textarea'
import { cn } from '@/lib/utils'
import { assistantApi } from '@/modules/assistant/assistant.client'
import type {
  AssistantMessage,
  AssistantMode,
  AssistantModel,
  AssistantModelRef,
  AssistantSession,
  PermissionRequest,
} from '@/modules/assistant/assistant.types'
import { agentForMode, inferMode } from '@/modules/assistant/auto-mode'
import {
  type PageContext,
  promptWithPageContext,
  readActivePageContext,
} from '@/modules/assistant/page-context'
import { useAssistantConversation } from '@/modules/assistant/use-assistant-conversation'

export interface AssistantChatProps {
  session: AssistantSession | null
  models: AssistantModel[]
  settingsFreeOnly: boolean
  defaultModel?:
    | import('@/modules/assistant/assistant.types').AssistantModelRef
    | null
  creating?: boolean
  onCreateSession?: (
    mode: AssistantMode,
    model: AssistantModelRef | null,
    prompt: string,
  ) => Promise<void>
  /** Starts a parallel multi-agent task and navigates to it. */
  onDelegate?: (prompt: string) => Promise<void>
  initialPrompt?: string | null
  onInitialPromptConsumed?: () => void
  compact?: boolean
  className?: string
}

function modelLabel(model: AssistantModel): string {
  return model.name || model.id
}

function money(value?: number | null): string {
  if (value === undefined || value === null) return 'unknown'
  if (value === 0) return 'free'
  return `$${value}/M`
}

function ModelPicker({
  models,
  current,
  freeOnly,
  disabled,
  onSelect,
}: {
  models: AssistantModel[]
  current: AssistantModelRef | null | undefined
  freeOnly: boolean
  disabled?: boolean
  onSelect: (model: AssistantModel) => void
}) {
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const selected = models.find(
    (m) => m.id === current?.id && m.providerId === current?.providerID,
  )
  // Every discovered model stays visible so the catalog is never hidden from
  // the user. Free-only mode blocks paid entries at selection instead.
  const visible = useMemo(() => {
    const search = query.trim().toLowerCase()
    return models
      .filter(
        (m) =>
          !search ||
          modelLabel(m).toLowerCase().includes(search) ||
          m.providerId.toLowerCase().includes(search),
      )
      .slice(0, 200)
  }, [models, query])

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        disabled={disabled}
        render={
          <Button
            variant="outline"
            size="sm"
            className="max-w-[240px] gap-1.5"
          />
        }
      >
        <Sparkles aria-hidden className="size-3.5 text-primary" />
        <span className="truncate">
          {selected ? modelLabel(selected) : (current?.id ?? 'Choose model')}
        </span>
        {selected && (selected.free || selected.local) ? (
          <Badge variant="secondary" className="ml-1 h-4 px-1.5 text-[10px]">
            {selected.local ? 'local' : 'free'}
          </Badge>
        ) : null}
        <ChevronDown aria-hidden className="size-3.5 opacity-60" />
      </PopoverTrigger>
      <PopoverContent align="end" className="w-[340px] p-0">
        <div className="flex items-center gap-2 border-border border-b px-3 py-2">
          <Search aria-hidden className="size-4 text-ink-2" />
          <Input
            autoFocus
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Search models"
            className="h-8 border-0 bg-transparent px-0 shadow-none focus-visible:ring-0"
          />
        </div>
        <div className="max-h-[320px] overflow-y-auto p-1">
          {visible.length === 0 ? (
            <p className="px-3 py-6 text-center text-ink-2 text-sm">
              No models found.
            </p>
          ) : (
            visible.map((model) => {
              const active =
                model.id === current?.id &&
                model.providerId === current?.providerID
              const blocked = freeOnly && !(model.free || model.local)
              return (
                <button
                  key={`${model.providerId}/${model.id}`}
                  type="button"
                  disabled={blocked}
                  title={blocked ? 'Blocked by free-only mode' : undefined}
                  onClick={() => {
                    onSelect(model)
                    setOpen(false)
                  }}
                  className={cn(
                    'flex w-full items-center gap-2 rounded-md px-2.5 py-2 text-left text-sm transition-colors hover:bg-muted',
                    active && 'bg-muted',
                    blocked &&
                      'cursor-not-allowed opacity-50 hover:bg-transparent',
                  )}
                >
                  <span className="min-w-0 flex-1">
                    <span className="block truncate font-medium">
                      {modelLabel(model)}
                    </span>
                    <span className="block truncate text-ink-2 text-xs">
                      {model.providerId}
                      {model.contextWindow
                        ? ` · ${Math.round(model.contextWindow / 1000)}k ctx`
                        : ''}
                      {model.tools ? '' : ' · no tools'}
                    </span>
                  </span>
                  {model.local ? (
                    <Badge variant="outline" className="h-4 px-1.5 text-[10px]">
                      local
                    </Badge>
                  ) : model.free ? (
                    <Badge
                      variant="secondary"
                      className="h-4 px-1.5 text-[10px]"
                    >
                      free
                    </Badge>
                  ) : (
                    <span className="text-[10px] text-ink-2">
                      {money(model.costInput)}
                      {blocked ? ' · free-only' : ''}
                    </span>
                  )}
                  {active ? (
                    <Check aria-hidden className="size-4 text-primary" />
                  ) : null}
                </button>
              )
            })
          )}
        </div>
        <p className="border-border border-t px-3 py-2 text-[11px] text-ink-2">
          {freeOnly
            ? 'Free-only mode is on. Paid models are listed but blocked.'
            : 'Prices are per million tokens, when the provider reports them.'}
        </p>
      </PopoverContent>
    </Popover>
  )
}

function ToolRow({
  name,
  status,
  input,
  output,
  error,
}: {
  name: string
  status: string
  input?: unknown
  output?: string | null
  error?: string | null
}) {
  const [open, setOpen] = useState(false)
  const running = status === 'running'
  return (
    <div className="overflow-hidden rounded-lg border border-border/70 bg-card/70">
      <button
        type="button"
        onClick={() => setOpen(!open)}
        className="flex w-full items-center gap-2 px-3 py-2 text-left transition-colors hover:bg-muted/50"
      >
        {running ? (
          <Loader2 aria-hidden className="size-3.5 animate-spin text-primary" />
        ) : error ? (
          <CircleAlert aria-hidden className="size-3.5 text-destructive" />
        ) : (
          <Check aria-hidden className="size-3.5 text-green" />
        )}
        <Wrench aria-hidden className="size-3.5 text-ink-3" />
        <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-ink">
          {name}
        </span>
        <span className="text-[10px] text-ink-3">
          {running ? 'running' : error ? 'failed' : 'done'}
        </span>
        <ChevronDown
          aria-hidden
          className={cn(
            'size-3.5 text-ink-3 transition-transform',
            open && 'rotate-180',
          )}
        />
      </button>
      {open ? (
        <div className="border-border/70 border-t bg-background/60 px-3 py-2">
          {input ? (
            <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-words font-mono text-[11px] text-ink-2">
              {JSON.stringify(input, null, 2)}
            </pre>
          ) : null}
          {output ? (
            <pre className="mt-2 max-h-64 overflow-auto whitespace-pre-wrap break-words font-mono text-[11px]">
              {output}
            </pre>
          ) : null}
          {error ? (
            <p className="mt-1 text-destructive text-xs">{error}</p>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}

function MessageBubble({
  message,
  onEdit,
  onRetry,
}: {
  message: AssistantMessage
  onEdit?: (text: string) => void
  onRetry?: () => void
}) {
  if (message.role === 'user') {
    return (
      <div className="flex w-full flex-col items-end gap-1">
        <div className="max-w-[85%] rounded-2xl rounded-br-md bg-secondary px-4 py-2.5 text-foreground text-sm shadow-xs">
          <p className="whitespace-pre-wrap break-words">{message.text}</p>
        </div>
        {onEdit ? (
          <button
            type="button"
            onClick={() => onEdit(message.text)}
            className="inline-flex items-center gap-1 text-[11px] text-ink-3 hover:text-ink"
          >
            <Pencil aria-hidden className="size-3" />
            Edit
          </button>
        ) : null}
      </div>
    )
  }
  return (
    <div className="flex w-full items-start gap-3">
      <div
        aria-hidden
        className="mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-md bg-primary/10"
      >
        <Sparkles className="size-3.5 text-primary" />
      </div>
      <div className="flex min-w-0 flex-1 flex-col gap-2 break-words text-sm">
        {message.reasoning ? (
          <details className="rounded-lg border border-border/60 bg-card/60 px-3 py-2">
            <summary className="cursor-pointer text-ink-2 text-xs">
              Reasoning
            </summary>
            <p className="mt-2 whitespace-pre-wrap text-ink-2 text-xs">
              {message.reasoning}
            </p>
          </details>
        ) : null}
        {message.tools.length > 0 ? (
          <div className="flex flex-col gap-1.5">
            {message.tools.map((tool) => (
              <ToolRow
                key={tool.id}
                name={tool.name}
                status={tool.status}
                input={tool.input}
                output={tool.output}
                error={tool.error}
              />
            ))}
          </div>
        ) : null}
        {message.text ? (
          <MessageResponse>{message.text}</MessageResponse>
        ) : null}
        {message.error ? (
          <p className="flex items-start gap-1.5 text-destructive text-xs">
            <CircleAlert aria-hidden className="mt-px size-3.5 shrink-0" />
            <span className="min-w-0 break-words">{message.error}</span>
          </p>
        ) : null}
        {onRetry ? (
          <button
            type="button"
            onClick={onRetry}
            className="inline-flex w-fit items-center gap-1 rounded-full border border-border px-2.5 py-1 text-[11px] text-ink-2 transition-colors hover:bg-muted hover:text-ink"
          >
            <RotateCcw aria-hidden className="size-3" />
            Regenerate
          </button>
        ) : null}
      </div>
    </div>
  )
}

function PermissionCard({
  request,
  onRespond,
}: {
  request: PermissionRequest
  onRespond: (decision: 'once' | 'always' | 'reject') => Promise<void>
}) {
  const [pending, setPending] = useState<'once' | 'always' | 'reject' | null>(
    null,
  )
  const respond = async (decision: 'once' | 'always' | 'reject') => {
    setPending(decision)
    try {
      await onRespond(decision)
    } finally {
      setPending(null)
    }
  }
  return (
    <div className="rounded-lg border border-amber-500/40 bg-amber-500/5 p-3">
      <div className="flex items-center gap-2">
        <ShieldCheck aria-hidden className="size-4 text-amber-600" />
        <p className="font-medium text-sm">Approval needed</p>
      </div>
      <p className="mt-1 text-ink-2 text-xs">
        The agent wants to use{' '}
        <span className="font-mono">{request.action}</span>
        {request.message ? `: ${request.message}` : '.'}
      </p>
      {request.resources.length > 0 ? (
        <ul className="mt-2 max-h-28 space-y-1 overflow-auto font-mono text-[11px] text-ink-2">
          {request.resources.map((resource) => (
            <li key={resource} className="truncate">
              {resource}
            </li>
          ))}
        </ul>
      ) : null}
      <div className="mt-3 flex flex-wrap gap-2">
        <Button
          size="sm"
          disabled={pending !== null}
          onClick={() => void respond('once')}
        >
          {pending === 'once' ? <Loader2 className="animate-spin" /> : null}
          Allow once
        </Button>
        <Button
          size="sm"
          variant="outline"
          disabled={pending !== null}
          onClick={() => void respond('always')}
        >
          Always allow
        </Button>
        <Button
          size="sm"
          variant="destructive"
          disabled={pending !== null}
          onClick={() => void respond('reject')}
        >
          Reject
        </Button>
      </div>
    </div>
  )
}

const SUGGESTIONS = [
  'Summarize this page and list the key claims.',
  'Compare the tabs I have open.',
  'Find the best laptop under $1,500 and cite the sources.',
]

export function AssistantChat({
  session,
  models,
  settingsFreeOnly,
  defaultModel,
  creating,
  onCreateSession,
  onDelegate,
  initialPrompt,
  onInitialPromptConsumed,
  compact,
  className,
}: AssistantChatProps) {
  const sessionId = session?.id ?? null
  const {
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
    respondToPermission,
  } = useAssistantConversation(sessionId)
  const [input, setInput] = useState('')
  const [createError, setCreateError] = useState<string | null>(null)
  const [delegating, setDelegating] = useState(false)
  const [pageContext, setPageContext] = useState<PageContext | null>(null)
  const [attachPage, setAttachPage] = useState(true)
  const [lastMode, setLastMode] = useState<AssistantMode>(
    session?.agent === 'browser-agent' ? 'agent' : 'ask',
  )
  const [currentModel, setCurrentModel] = useState<AssistantModelRef | null>(
    session?.model ?? defaultModel ?? null,
  )
  const scrollRef = useRef<HTMLDivElement | null>(null)
  const consumedPrompt = useRef<string | null>(null)

  useEffect(() => {
    setCurrentModel(session?.model ?? defaultModel ?? null)
  }, [session?.model, defaultModel])

  useEffect(() => {
    if (session?.agent) {
      setLastMode(session.agent === 'browser-agent' ? 'agent' : 'ask')
    }
  }, [session?.agent])

  useEffect(() => {
    let cancelled = false
    const load = () => {
      void readActivePageContext().then((context) => {
        if (!cancelled) setPageContext(context)
      })
    }
    load()
    const onActivated = () => load()
    const onUpdated = (_tabId: number, info: { status?: string }) => {
      if (info.status === 'complete') load()
    }
    try {
      chrome.tabs?.onActivated?.addListener(onActivated)
      chrome.tabs?.onUpdated?.addListener(onUpdated)
    } catch {
      // Not running as an extension.
    }
    return () => {
      cancelled = true
      try {
        chrome.tabs?.onActivated?.removeListener(onActivated)
        chrome.tabs?.onUpdated?.removeListener(onUpdated)
      } catch {
        // Ignore teardown when Chrome APIs are absent.
      }
    }
  }, [])

  useEffect(() => {
    if (!initialPrompt || !sessionId) return
    if (consumedPrompt.current === initialPrompt) return
    consumedPrompt.current = initialPrompt
    void (async () => {
      await send(
        promptWithPageContext(initialPrompt, attachPage ? pageContext : null),
      )
      onInitialPromptConsumed?.()
    })()
  }, [
    initialPrompt,
    sessionId,
    send,
    onInitialPromptConsumed,
    attachPage,
    pageContext,
  ])

  // biome-ignore lint/correctness/useExhaustiveDependencies: scroll on new output
  useEffect(() => {
    const node = scrollRef.current
    if (node) node.scrollTop = node.scrollHeight
  }, [messages, optimistic, liveText, liveTools])

  const submit = async () => {
    const text = input.trim()
    if (!text || busy) return
    // One composer: questions stay read-only, tasks run as an agent. The
    // switch happens before the message is queued so the whole turn (tools
    // included) uses the right agent.
    const nextMode = inferMode(text)
    setLastMode(nextMode)
    if (!sessionId) {
      if (!onCreateSession) return
      setCreateError(null)
      try {
        await onCreateSession(nextMode, currentModel, text)
        setInput('')
      } catch (err) {
        setCreateError(err instanceof Error ? err.message : String(err))
      }
      return
    }
    const nextAgent = agentForMode(nextMode)
    if (session?.agent && session.agent !== nextAgent) {
      try {
        await assistantApi.selectAgent(sessionId, nextAgent)
      } catch (err) {
        setCreateError(err instanceof Error ? err.message : String(err))
        return
      }
    }
    setInput('')
    await send(promptWithPageContext(text, attachPage ? pageContext : null))
  }

  const allMessages = [...messages, ...optimistic]
  const lastUser = [...allMessages].reverse().find((m) => m.role === 'user')
  const lastMessage = allMessages[allMessages.length - 1]
  const hasOutput = Boolean(liveText || liveReasoning || liveTools.length)
  const isEmpty = allMessages.length === 0 && !hasOutput
  const streaming = status === 'streaming' || status === 'sending'
  const draftIsAgent = Boolean(input.trim()) && inferMode(input) === 'agent'

  return (
    <div className={cn('flex h-full min-h-0 flex-col', className)}>
      <header className="flex flex-wrap items-center gap-2 border-border border-b px-4 py-2.5">
        <div className="flex min-w-0 items-center gap-2.5">
          <span
            aria-hidden
            className="flex size-6 items-center justify-center rounded-md bg-primary/10"
          >
            <Sparkles className="size-3.5 text-primary" />
          </span>
          <span className="font-semibold text-[13px] tracking-[-0.01em]">
            Assistant
          </span>
          {busy ? (
            <span className="flex items-center gap-1.5 text-[11px] text-ink-3">
              <span className="size-1.5 animate-pulse-dot rounded-full bg-primary" />
              working…
            </span>
          ) : (
            <span className="text-[11px] text-ink-3">ready</span>
          )}
        </div>
        <div className="ml-auto flex items-center gap-2">
          <ModelPicker
            models={models}
            current={currentModel}
            freeOnly={settingsFreeOnly}
            disabled={busy}
            onSelect={(model) => {
              const ref: AssistantModelRef = {
                id: model.id,
                providerID: model.providerId,
              }
              setCurrentModel(ref)
              if (sessionId) void assistantApi.selectModel(sessionId, ref)
            }}
          />
          {busy ? (
            <Button size="sm" variant="outline" onClick={() => void stop()}>
              <Square aria-hidden className="size-3.5" />
              Stop
            </Button>
          ) : null}
        </div>
      </header>

      <div ref={scrollRef} className="min-h-0 flex-1 overflow-y-auto">
        <div
          className={cn(
            'mx-auto flex w-full max-w-3xl flex-col gap-6 px-4 py-6 sm:px-6',
            isEmpty && 'min-h-full justify-center',
          )}
        >
          {isEmpty ? (
            <div className="m-auto w-full max-w-lg py-8 text-center">
              <div className="mx-auto mb-4 flex size-12 items-center justify-center rounded-xl bg-primary text-primary-foreground shadow-card">
                <Sparkles aria-hidden className="size-6" />
              </div>
              <h2 className="font-semibold text-2xl text-foreground tracking-[-0.02em]">
                How can I help?
              </h2>
              <p className="mx-auto mt-2 max-w-md text-ink-2 text-sm leading-relaxed">
                Ask a question about the page, or tell me what to do. I answer
                questions here and switch into browser work on my own when a
                task needs it.
              </p>
              <div className="mt-6 grid gap-2 text-left sm:grid-cols-2">
                {SUGGESTIONS.map((suggestion) => (
                  <button
                    key={suggestion}
                    type="button"
                    className="group flex items-center gap-2 rounded-xl border border-border bg-card px-3.5 py-3 text-[13px] text-ink shadow-xs transition-colors hover:border-primary/40 hover:bg-accent-tint sm:last:col-span-2"
                    onClick={() => setInput(suggestion)}
                  >
                    <span className="min-w-0 flex-1">{suggestion}</span>
                    <ChevronDown
                      aria-hidden
                      className="size-3.5 shrink-0 -rotate-90 text-ink-3 transition-colors group-hover:text-primary"
                    />
                  </button>
                ))}
              </div>
            </div>
          ) : null}

          {allMessages.map((message) => (
            <MessageBubble
              key={message.id}
              message={message}
              onEdit={
                !busy && message.role === 'user'
                  ? (text) => setInput(text)
                  : undefined
              }
              onRetry={
                !busy &&
                message === lastMessage &&
                message.role === 'assistant' &&
                lastUser
                  ? () => void send(lastUser.text)
                  : undefined
              }
            />
          ))}

          {permissions.map((permission) => (
            <PermissionCard
              key={permission.id}
              request={permission}
              onRespond={(decision) =>
                respondToPermission(permission, decision)
              }
            />
          ))}

          {hasOutput ? (
            <div className="flex w-full items-start gap-3">
              <div
                aria-hidden
                className="mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-md bg-primary/10"
              >
                <Sparkles className="size-3.5 text-primary" />
              </div>
              <div className="flex min-w-0 flex-1 flex-col gap-2 break-words text-sm">
                {liveReasoning ? (
                  <details className="rounded-lg border border-border/60 bg-card/60 px-3 py-2">
                    <summary className="cursor-pointer text-ink-2 text-xs">
                      Reasoning
                    </summary>
                    <p className="mt-2 whitespace-pre-wrap text-ink-2 text-xs">
                      {liveReasoning}
                    </p>
                  </details>
                ) : null}
                {liveTools.length > 0 ? (
                  <div className="flex flex-col gap-1.5">
                    {liveTools.map((tool) => (
                      <ToolRow
                        key={tool.id}
                        name={tool.name}
                        status={tool.status}
                        input={tool.input}
                        output={tool.output}
                        error={tool.error}
                      />
                    ))}
                  </div>
                ) : null}
                {liveText ? (
                  <MessageResponse isAnimating={streaming}>
                    {liveText}
                  </MessageResponse>
                ) : null}
              </div>
            </div>
          ) : streaming ? (
            <div className="flex items-center gap-3 text-ink-2 text-xs">
              <div
                aria-hidden
                className="flex size-6 items-center justify-center rounded-md bg-primary/10"
              >
                <Sparkles className="size-3.5 text-primary" />
              </div>
              <span className="flex items-center gap-1.5">
                <Loader2 aria-hidden className="size-3.5 animate-spin" />
                Thinking…
              </span>
            </div>
          ) : null}

          {error || createError ? (
            <div className="flex items-start gap-2 rounded-lg border border-destructive/30 bg-destructive/5 px-3 py-2.5 text-destructive text-xs">
              <CircleAlert aria-hidden className="mt-px size-4 shrink-0" />
              <span className="min-w-0 break-words">
                {error ?? createError}
              </span>
            </div>
          ) : null}
        </div>
      </div>

      <div className="border-border border-t bg-background/80 px-4 py-3 backdrop-blur sm:px-6">
        <div className="mx-auto w-full max-w-3xl">
          {pageContext ? (
            <button
              type="button"
              onClick={() => setAttachPage((attached) => !attached)}
              className={cn(
                'mb-2 inline-flex max-w-full items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px] transition-colors',
                attachPage
                  ? 'border-primary/30 bg-accent-tint text-ink'
                  : 'border-border text-ink-3 hover:bg-muted hover:text-ink',
              )}
            >
              <Globe aria-hidden className="size-3 shrink-0" />
              <span className="min-w-0 truncate">
                {pageContext.title || pageContext.url}
              </span>
              {pageContext.selectedText ? (
                <Badge variant="outline" className="h-4 px-1.5 text-[10px]">
                  selection
                </Badge>
              ) : null}
              <span className="shrink-0 font-medium">
                {attachPage ? 'attached' : 'attach page'}
              </span>
            </button>
          ) : null}
          <form
            onSubmit={(event) => {
              event.preventDefault()
              void submit()
            }}
            className="flex items-end gap-1.5 rounded-xl border border-border bg-card p-2 shadow-xs transition-[border-color,box-shadow] focus-within:border-ring focus-within:ring-2 focus-within:ring-ring/20"
          >
            <Textarea
              value={input}
              onChange={(event) => setInput(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && !event.shiftKey) {
                  event.preventDefault()
                  void submit()
                }
              }}
              placeholder="Ask about this page, or tell me what to do…"
              rows={1}
              className="max-h-40 min-h-9 resize-none border-0 bg-transparent px-2 py-1.5 shadow-none focus-visible:ring-0"
              disabled={creating}
            />
            {onDelegate ? (
              <Button
                type="button"
                size="icon"
                variant="outline"
                aria-label="Run with parallel agents"
                title="Run with parallel agents"
                disabled={busy || creating || delegating || !input.trim()}
                onClick={async () => {
                  setDelegating(true)
                  try {
                    await onDelegate(input.trim())
                    setInput('')
                  } catch (err) {
                    setCreateError(
                      err instanceof Error ? err.message : String(err),
                    )
                  } finally {
                    setDelegating(false)
                  }
                }}
                className={cn('shrink-0 rounded-lg', !draftIsAgent && 'hidden')}
              >
                {delegating ? (
                  <Loader2 className="animate-spin" />
                ) : (
                  <Users aria-hidden />
                )}
              </Button>
            ) : null}
            <Button
              type="submit"
              size="icon"
              disabled={busy || creating || !input.trim()}
              aria-label="Send"
              className="shrink-0 rounded-lg"
            >
              {creating || status === 'sending' ? (
                <Loader2 className="animate-spin" />
              ) : (
                <Send aria-hidden />
              )}
            </Button>
          </form>
          <div className="mt-2 flex flex-wrap items-center gap-2 text-[11px] text-ink-3">
            <span>
              {busy && lastMode === 'agent'
                ? 'Working in its own tabs; sensitive actions ask first.'
                : 'Questions stay read-only. Tasks switch to a browser agent automatically.'}
            </span>
            {settingsFreeOnly ? (
              <Badge variant="secondary" className="h-4 px-1.5 text-[10px]">
                free-only
              </Badge>
            ) : null}
            {!compact ? (
              <span className="ml-auto hidden sm:inline">
                Enter to send · Shift+Enter for a new line
              </span>
            ) : null}
          </div>
        </div>
      </div>
    </div>
  )
}

import { chatErrorMessage } from '@roo/shared/schemas/chat-error'
import { createParser, type EventSourceMessage } from 'eventsource-parser'
import { getAgentServerUrl } from '@/lib/browser/helpers'
import { logError } from '@/lib/log-error'
import { mcpServerStorage } from '@/lib/mcp/mcpServerStorage'
import { buildChatRequestBody } from '@/lib/messaging/server/buildChatRequestBody'
import { personalizationStorage } from '../personalization/personalizationStorage'
import { scheduleSystemPrompt } from './scheduleSystemPrompt'
import type { ToolCallExecution } from './scheduleTypes'

export interface ActiveTab {
  id?: number
  url?: string
  title?: string
}

export interface ChatServerRequest {
  message: string
  conversationId?: string
  windowId?: number
  activeTab?: ActiveTab
  signal?: AbortSignal
  providerId?: string
}

export interface ChatServerResponse {
  text: string
  conversationId: string
  finalResult: string
  executionLog: string
  toolCalls: ToolCallExecution[]
}

interface ParsedStreamResult {
  fullText: string
  finalResult: string
  executionLog: string
  toolCalls: ToolCallExecution[]
  error: string | null
}

type UIMessageEvent =
  | { type: 'text-delta'; id: string; delta: string }
  | {
      type: 'tool-input-available'
      toolCallId: string
      toolName: string
      input: unknown
    }
  | { type: 'tool-output-available'; toolCallId: string; output: unknown }
  | { type: 'tool-output-error'; toolCallId: string; errorText: string }
  | { type: 'error'; errorText: string }
  | { type: 'finish'; finishReason: string }

interface StreamParseState {
  fullText: string
  currentStepText: string
  lastTextBeforeToolCall: string
  executionSteps: string[]
  toolCallsMap: Map<string, ToolCallExecution>
  error: string | null
  receivedFinish: boolean
}

/** Wait before asking again to stop a run the server has not started yet. */
const STOP_RETRY_MS = 250

/**
 * Runs one chat turn and collects its answer. Aborting `request.signal` stops
 * the run on the server. Closing the response alone would not: it is only a
 * view of the run, and the agent would work on with nobody able to stop it.
 */
export async function getChatServerResponse(
  request: ChatServerRequest,
): Promise<ChatServerResponse> {
  const { signal } = request
  signal?.throwIfAborted()
  const conversationId = request.conversationId ?? crypto.randomUUID()
  const connection = new AbortController()
  let ended = false
  const stop = async () => {
    try {
      await stopServerRun(conversationId, () => ended)
    } catch (error) {
      logError(error, { message: 'Could not stop a scheduled run' })
    } finally {
      connection.abort(signal?.reason)
    }
  }
  signal?.addEventListener('abort', stop, { once: true })
  try {
    return await requestChat({
      ...request,
      conversationId,
      signal: connection.signal,
    })
  } finally {
    ended = true
    signal?.removeEventListener('abort', stop)
  }
}

/**
 * Asks until the run is stopped or its request has ended: a stop that
 * overtakes the request finds no run yet, and the agent would still start.
 */
async function stopServerRun(
  conversationId: string,
  ended: () => boolean,
): Promise<void> {
  const agentServerUrl = await getAgentServerUrl()
  while (!ended()) {
    const response = await fetch(
      `${agentServerUrl}/chat/${conversationId}/stop`,
      { method: 'POST' },
    )
    if (!response.ok) {
      throw new Error(`Stop failed: ${response.status} ${response.statusText}`)
    }
    const { stopped } = (await response.json()) as { stopped: boolean }
    if (stopped) return
    await new Promise((resolve) => setTimeout(resolve, STOP_RETRY_MS))
  }
}

async function requestChat(
  request: ChatServerRequest & { conversationId: string },
): Promise<ChatServerResponse> {
  const agentServerUrl = await getAgentServerUrl()
  // No provider lookup here any more. The server holds the list and the
  // selection, so a job names an id or names nothing and the server resolves
  // it. That also removes the guard this path needed when it did the lookup
  // itself: an unreachable list could not be told apart from an empty one, so
  // a job risked running on the built-in provider with the wrong credentials.
  const { conversationId } = request
  const personalization = await personalizationStorage.getValue()

  const mcpServers = (await mcpServerStorage.getValue()) ?? []
  const enabledMcpServers = mcpServers
    .filter((s) => s.type === 'managed')
    .map((s) => s.managedServerName)
    .filter((name): name is string => !!name)
  const customMcpServers = mcpServers
    .filter((s) => s.type === 'custom' && !!s.config?.url)
    // biome-ignore lint/style/noNonNullAssertion: filter guarantees url exists
    .map((s) => ({ name: s.displayName, url: s.config!.url }))

  const response = await fetch(`${agentServerUrl}/chat`, {
    method: 'POST',
    signal: request.signal,
    headers: {
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      messages: [{ role: 'user', content: request.message }],
      ...buildChatRequestBody({
        providerId: request.providerId,
        message: request.message,
        conversationId,
        browserContext:
          request.activeTab ||
          request.windowId ||
          enabledMcpServers.length ||
          customMcpServers.length
            ? {
                windowId: request.windowId,
                activeTab: request.activeTab,
                enabledMcpServers:
                  enabledMcpServers.length > 0 ? enabledMcpServers : undefined,
                customMcpServers:
                  customMcpServers.length > 0 ? customMcpServers : undefined,
              }
            : undefined,
        userSystemPrompt: `${personalization}\n${scheduleSystemPrompt}`,
        isScheduledTask: true,
      }),
    }),
  })

  if (!response.ok) {
    const body = await response.text().catch(() => '')
    const reason = body ? chatErrorMessage(body) : ''
    throw new Error(
      reason ||
        `Chat request failed: ${response.status} ${response.statusText}`,
    )
  }

  const parsed = await parseUIMessageStream(response)

  if (parsed.error) {
    throw new Error(parsed.error)
  }

  return {
    text: parsed.fullText,
    conversationId,
    finalResult: parsed.finalResult,
    executionLog: parsed.executionLog,
    toolCalls: parsed.toolCalls,
  }
}

function processEvent(event: UIMessageEvent, state: StreamParseState): void {
  if (event.type === 'text-delta') {
    const text = event.delta
    state.fullText += text
    state.currentStepText += text
    state.lastTextBeforeToolCall += text
  } else if (event.type === 'tool-input-available') {
    const toolCall: ToolCallExecution = {
      id: event.toolCallId,
      name: event.toolName,
      input: event.input,
      timestamp: new Date().toISOString(),
    }

    state.toolCallsMap.set(event.toolCallId, toolCall)

    if (state.currentStepText.trim()) {
      state.executionSteps.push(state.currentStepText.trim())
      state.currentStepText = ''
    }
  } else if (event.type === 'tool-output-available') {
    const existingCall = state.toolCallsMap.get(event.toolCallId)
    if (existingCall) {
      existingCall.output = event.output
    }
  } else if (event.type === 'tool-output-error') {
    const existingCall = state.toolCallsMap.get(event.toolCallId)
    if (existingCall) {
      // Run history renders these strings verbatim, so unwrap the envelope the
      // server serializes into errorText.
      existingCall.error = chatErrorMessage(event.errorText)
    }
  } else if (event.type === 'error') {
    state.error = chatErrorMessage(event.errorText)
  } else if (event.type === 'finish') {
    state.receivedFinish = true
  }
}

async function parseUIMessageStream(
  response: Response,
): Promise<ParsedStreamResult> {
  if (!response.body) {
    throw new Error('Response body is not readable')
  }

  const state: StreamParseState = {
    fullText: '',
    currentStepText: '',
    lastTextBeforeToolCall: '',
    executionSteps: [],
    toolCallsMap: new Map(),
    error: null,
    receivedFinish: false,
  }

  const parser = createParser({
    onEvent(event: EventSourceMessage) {
      if (event.data === '[DONE]') return

      try {
        const parsedEvent = JSON.parse(event.data) as UIMessageEvent
        processEvent(parsedEvent, state)
      } catch {}
    },
  })

  try {
    const reader = response.body.getReader()
    const decoder = new TextDecoder()

    while (true) {
      const { done, value } = await reader.read()

      if (done) break

      const chunk = decoder.decode(value, { stream: true })
      parser.feed(chunk)
    }

    if (!state.receivedFinish && !state.error) {
      state.error =
        'Stream ended unexpectedly without completion. The task may have been interrupted.'
    }

    const finalResult = state.currentStepText.trim()
      ? state.currentStepText.trim()
      : state.lastTextBeforeToolCall.trim()

    const allSteps = [...state.executionSteps]
    if (finalResult) {
      allSteps.push(finalResult)
    }

    return {
      fullText: state.fullText,
      finalResult,
      executionLog: allSteps.join('\n\n'),
      toolCalls: Array.from(state.toolCallsMap.values()),
      error: state.error,
    }
  } catch (error) {
    return {
      fullText: state.fullText,
      finalResult: '',
      executionLog: state.executionSteps.join('\n\n'),
      toolCalls: Array.from(state.toolCallsMap.values()),
      error:
        error instanceof Error
          ? error.message
          : String(error || 'Unknown error'),
    }
  }
}

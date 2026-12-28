import { chatErrorMessage } from '@roo/shared/schemas/chat-error'
import { createParser, type EventSourceMessage } from 'eventsource-parser'
import { getAgentServerUrl } from '@/lib/browser/helpers'
import { streamFetch } from '@/lib/browser/streamFetch'
import { declinedAppsStorage } from '@/lib/declined-apps/storage'
import { mcpServerStorage } from '@/lib/mcp/mcpServerStorage'
import {
  filterSignedInManagedServers,
  type UserMCPIntegrationsList,
} from '@/lib/mcp/user-integrations'
import { buildChatRequestBody } from '@/lib/messaging/server/buildChatRequestBody'
import { personalizationStorage } from '../personalization/personalizationStorage'
import { RunStoppedError } from './runStopped'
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
  /**
   * Follow the chat that already runs under `conversationId`, which another
   * browser profile started, from its beginning. A new one starts when the
   * server has none.
   */
  resume?: boolean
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
  stopped: boolean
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
  | { type: 'abort' }
  | { type: 'finish'; finishReason: string }

interface StreamParseState {
  fullText: string
  currentStepText: string
  lastTextBeforeToolCall: string
  executionSteps: string[]
  toolCallsMap: Map<string, ToolCallExecution>
  error: string | null
  stopped: boolean
  receivedFinish: boolean
}

/** The connection to a chat broke. Its agent may well be working on. */
class ChatConnectionError extends Error {}

const REJOIN_TRIES = 3
const REJOIN_DELAY_MS = 500

/**
 * Runs one chat turn and collects its answer. When only the connection breaks,
 * it joins the chat again, which streams from its beginning: failing instead
 * would start a second agent for the retry, beside the one still at work.
 */
export async function getChatServerResponse(
  request: ChatServerRequest,
): Promise<ChatServerResponse> {
  const conversationId = request.conversationId ?? crypto.randomUUID()
  let response = await settled(requestChat({ ...request, conversationId }))
  let triesLeft = REJOIN_TRIES
  while (response.error instanceof ChatConnectionError) {
    if (request.signal?.aborted || triesLeft === 0) break
    await new Promise((resolve) => setTimeout(resolve, REJOIN_DELAY_MS))
    const joined = await joinChat(conversationId, request.signal).catch(
      () => null,
    )
    if (!joined) {
      triesLeft--
      continue
    }
    // The server does not have it, so there is nothing to go on with.
    if (joined.status !== 200) break
    triesLeft = REJOIN_TRIES
    response = await settled(readChatResponse(joined, conversationId))
  }
  if (response.error) throw response.error
  return response.value as ChatServerResponse
}

async function settled<T>(
  promise: Promise<T>,
): Promise<{ value?: T; error?: Error }> {
  try {
    return { value: await promise }
  } catch (error) {
    return { error: error instanceof Error ? error : new Error(String(error)) }
  }
}

async function joinChat(
  conversationId: string,
  signal: AbortSignal | undefined,
): Promise<Response> {
  const agentServerUrl = await getAgentServerUrl()
  return streamFetch(`${agentServerUrl}/chat/${conversationId}/stream`, {
    signal,
  })
}

async function requestChat(
  request: ChatServerRequest & { conversationId: string },
): Promise<ChatServerResponse> {
  const { conversationId } = request
  if (request.resume) {
    const running = await joinChat(conversationId, request.signal)
    if (running.status === 200) return readChatResponse(running, conversationId)
  }
  const agentServerUrl = await getAgentServerUrl()
  // No provider lookup here any more. The server holds the list and the
  // selection, so a job names an id or names nothing and the server resolves
  // it. That also removes the guard this path needed when it did the lookup
  // itself: an unreachable list could not be told apart from an empty one, so
  // a job risked running on the built-in provider with the wrong credentials.
  const personalization = await personalizationStorage.getValue()
  const declinedApps = await declinedAppsStorage.getValue()

  const mcpServers = (await mcpServerStorage.getValue()) ?? []
  const managedServerNames = mcpServers
    .filter((s) => s.type === 'managed')
    .map((s) => s.managedServerName)
    .filter((name): name is string => !!name)
  let userIntegrations: UserMCPIntegrationsList | undefined
  if (managedServerNames.length > 0) {
    try {
      const integrationsResponse = await fetch(
        `${agentServerUrl}/klavis/user-integrations?refresh=1`,
        { signal: request.signal },
      )
      if (integrationsResponse.ok) {
        userIntegrations =
          (await integrationsResponse.json()) as UserMCPIntegrationsList
      }
    } catch {
      // Sign-in state unknown: keep the stored apps as before.
    }
  }
  const enabledMcpServers = filterSignedInManagedServers(
    managedServerNames,
    userIntegrations,
  )
  const customMcpServers = mcpServers
    .filter((s) => s.type === 'custom' && !!s.config?.url)
    // biome-ignore lint/style/noNonNullAssertion: filter guarantees url exists
    .map((s) => ({ name: s.displayName, url: s.config!.url }))

  const response = await streamFetch(`${agentServerUrl}/chat`, {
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
        declinedApps,
        isScheduledTask: true,
      }),
    }),
  }).catch((error) => {
    // The request can have arrived all the same.
    throw new ChatConnectionError(errorText(error))
  })

  if (!response.ok) {
    const body = await response.text().catch(() => '')
    const reason = body ? chatErrorMessage(body) : ''
    throw new Error(
      reason ||
        `Chat request failed: ${response.status} ${response.statusText}`,
    )
  }

  return readChatResponse(response, conversationId)
}

function errorText(error: unknown): string {
  return error instanceof Error
    ? error.message
    : String(error || 'Unknown error')
}

async function readChatResponse(
  response: Response,
  conversationId: string,
): Promise<ChatServerResponse> {
  const parsed = await parseUIMessageStream(response)

  if (parsed.stopped && !parsed.error) throw new RunStoppedError()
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
  } else if (event.type === 'abort') {
    state.stopped = true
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
    stopped: false,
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

    if (!state.receivedFinish && !state.error && !state.stopped) {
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
      stopped: state.stopped,
    }
  } catch (error) {
    throw new ChatConnectionError(errorText(error))
  }
}

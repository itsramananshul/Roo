/**
 * @license
 * Copyright 2025 BrowserOS
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import type { Browser } from '@roo/browser-core/browser'
import type { BrowserSession } from '@roo/browser-core/core/session'
import {
  AcpAgentTargetSchema,
  ChatAccessModeSchema,
  RooAgentTargetSchema,
} from '@roo/shared/schemas/agent'
import {
  type BrowserContext,
  BrowserContextSchema,
} from '@roo/shared/schemas/browser-context'
import { LLMConfigSchema } from '@roo/shared/schemas/llm'
import { z } from 'zod'
import type { ServerActivity } from './services/server-activity'

export type { BrowserContext }

export const AgentLLMConfigSchema = LLMConfigSchema.extend({
  model: z.string().min(1, 'Model name is required'),
  upstreamProvider: z.string().optional(),
  // Set when testing an existing provider. Its stored credentials are redacted
  // from the client, so the test route fills blank credential fields from the
  // saved row (matching type) rather than failing on an empty key.
  providerId: z.string().optional(),
  supportsReasoning: z.boolean().optional(),
})

const PreviousConversationSchema = z
  .union([
    z.array(
      z.object({
        role: z.enum(['user', 'assistant']),
        content: z.string(),
        /** The id the client shows it under. */
        id: z.string().trim().min(1).max(200).optional(),
      }),
    ),
    z.string(),
  ])
  .optional()
  .transform((value) => {
    if (typeof value !== 'string') return value
    if (!value.trim()) return undefined
    return [{ role: 'user' as const, content: value }]
  })

const ChatInputSchema = z.object({
  conversationId: z.string().uuid(),
  message: z.string().optional().default(''),
  contextWindowSize: z.number().optional(),
  browserContext: BrowserContextSchema.optional(),
  userSystemPrompt: z.string().optional(),
  isScheduledTask: z.boolean().optional().default(false),
  userWorkingDir: z.string().min(1).optional(),
  supportsImages: z.boolean().optional().default(true),
  /** Absent when the client does not know, as for a scheduled task. */
  supportsReasoning: z.boolean().optional(),
  /**
   * @deprecated There is one mode. Still accepted so older clients, stored
   * actions and scheduled jobs that send `chat` keep working; every turn runs
   * the unified agent regardless (see api/services/unified-mode.ts).
   */
  mode: z.enum(['chat', 'agent']).optional().default('agent'),
  /**
   * How much autonomy the turn has. `manual` acts only on explicit orders,
   * `auto` keeps browser and MCP work autonomous while withholding filesystem
   * writes and the shell, and `full` leaves every tool on. Chosen per turn, so
   * the modes can change without starting a new conversation.
   */
  accessMode: ChatAccessModeSchema.optional().default('full'),
  origin: z.enum(['sidepanel', 'newtab']).optional().default('sidepanel'),
  /**
   * Per-conversation memory switch. Absent means on, which keeps older
   * clients behaving as before. Incognito (`persist: false`) turns memory off
   * regardless, because nothing may outlive the turn there.
   */
  memoryEnabled: z.boolean().optional(),
  declinedApps: z.array(z.string()).optional(),
  /**
   * A standing objective from `/goal`. A string sets it, `null` clears it, and
   * absence leaves the conversation's current goal untouched.
   */
  goal: z.union([z.string().trim().max(100_000), z.null()]).optional(),
  /**
   * Set by Try again: the same message is sent again because its turn failed,
   * so it replaces the unanswered one instead of joining it.
   */
  retry: z.boolean().optional(),
  /**
   * The id the client shows this message under. The conversation keeps it, so
   * both sides can tell this message from another one with the same words.
   */
  messageId: z.string().trim().min(1).max(200).optional(),
  selectedText: z.string().optional(),
  selectedTextTruncated: z.boolean().optional(),
  selectedTextTotalLength: z.number().int().nonnegative().optional(),
  selectedTextSource: z
    .object({
      url: z.string(),
      title: z.string(),
    })
    .optional(),
  previousConversation: PreviousConversationSchema,
  // Whether this conversation is written to the local database. False for
  // incognito and temporary chats, where the server stays stateless.
  //
  // Defaults to true. It replaces historyMode, whose values were 'local' and
  // 'cloud' and whose default was 'cloud', so a caller that simply omitted it
  // silently got no history at all. That default was safe only while the
  // cloud still held the conversation; there is no cloud now, so the safe
  // default is the one that keeps the data.
  persist: z.boolean().optional(),
  /** @deprecated Superseded by `persist`. Still accepted, since the extension updates independently of the browser binary. */
  historyMode: z.enum(['local', 'cloud']).optional(),
  // Per file: 25 MB as base64 plus a data-URL header. Bun refuses bodies over
  // 128 MB before this schema runs, so the composer also caps the total.
  attachments: z
    .array(
      z.object({
        mediaType: z.string().min(1).max(255),
        data: z.string().min(1).max(35_000_000),
        /** Optional display name, used when the file is folded into the prompt. */
        name: z.string().max(255).optional(),
      }),
    )
    .max(10)
    .optional(),
})

/**
 * The provider half of a chat request, now optional.
 *
 * The server holds the provider list and which one is selected, so a client
 * only has to name an id, and need not even do that: with nothing given the
 * selected provider is used. Every field stays accepted because the extension
 * updates independently of the browser binary, so a shipped build can be
 * running a client that still sends the whole configuration inline. The server
 * can stop requiring these; it cannot stop accepting them.
 */
const OptionalAgentLLMConfigSchema = LLMConfigSchema.partial().extend({
  model: z.string().min(1).optional(),
  upstreamProvider: z.string().optional(),
})

const RooChatRequestSchema = OptionalAgentLLMConfigSchema.merge(ChatInputSchema)
  .extend({
    target: RooAgentTargetSchema.partial({ providerId: true }).optional(),
  })
  .transform((request) => ({
    ...request,
    target: {
      type: 'browseros' as const,
      providerId:
        request.target?.providerId || request.providerId || request.provider,
    },
  }))

const AcpChatRequestSchema = ChatInputSchema.extend({
  target: AcpAgentTargetSchema,
  /**
   * Model for this conversation, overriding the agent's saved default. A
   * conversation pinned to a model keeps using it even when another
   * conversation selects a different one, since each ACP session is keyed by
   * agent and conversation.
   */
  modelId: z.string().trim().min(1).optional(),
})

export const ChatRequestSchema = z.union([
  AcpChatRequestSchema,
  RooChatRequestSchema,
])

/**
 * The fields a pre-warm needs: which ACP agent, how the turn may act, and the
 * browser context whose custom MCP servers the agent process is started with.
 * It deliberately carries no message or history.
 */
export const WarmChatRequestSchema = ChatInputSchema.pick({
  mode: true,
  accessMode: true,
  browserContext: true,
  userWorkingDir: true,
  persist: true,
  historyMode: true,
}).extend({
  target: AcpAgentTargetSchema,
  modelId: z.string().trim().min(1).optional(),
})

export type AcpChatRequest = z.infer<typeof AcpChatRequestSchema>
export type WarmChatRequest = z.infer<typeof WarmChatRequestSchema>
export type RooChatRequest = z.infer<typeof RooChatRequestSchema>

/**
 * A message typed while a turn is already running. It joins the live run
 * instead of stopping it, so the agent treats it as an added instruction.
 */
export const SteerRequestSchema = z.object({
  message: z.string().trim().min(1),
  /** The tab it was sent from. */
  browserContext: BrowserContextSchema.pick({
    windowId: true,
    activeTab: true,
  }).optional(),
})
export type SteerRequest = z.infer<typeof SteerRequestSchema>

/** Picks the conversation's access mode without sending a turn. */
export const AccessModeRequestSchema = z.object({
  accessMode: ChatAccessModeSchema,
})

/** Sets or clears the conversation's standing goal without sending a turn. */
export const GoalRequestSchema = z.object({
  goal: z.union([z.string().trim().min(1).max(100_000), z.null()]),
  /** False in incognito, where the goal must not reach the database. */
  persist: z.boolean().optional(),
})
export type GoalRequest = z.infer<typeof GoalRequestSchema>

/**
 * A roo request after its provider has been filled from the stored row.
 *
 * The wire shape leaves the provider optional so a client can send an id alone,
 * or nothing at all. Everything past the route boundary needs it resolved, and
 * this type is what says so rather than an assertion at the call site.
 */
export type HydratedRooChatRequest = RooChatRequest & {
  provider: NonNullable<RooChatRequest['provider']>
  target: { type: 'browseros'; providerId: string }
}

/** What the chat service works on: every provider already resolved. */
export type HydratedChatRequest = AcpChatRequest | HydratedRooChatRequest
export type ChatRequest = z.infer<typeof ChatRequestSchema>

export type Env = {
  Bindings: {
    server: ReturnType<typeof Bun.serve>
  }
}

export interface HttpServerConfig {
  port: number
  host?: string

  version: string
  browser: Browser
  browserSession: BrowserSession

  rooId?: string
  executionDir: string
  resourcesDir: string
  aiSdkDevtoolsEnabled?: boolean
  activity?: ServerActivity
  onShutdown?: () => void
}

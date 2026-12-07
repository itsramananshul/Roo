/**
 * @license
 * Copyright 2026 BrowserOS
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Assistant types come from the generated `@browseros/claw-api` contract.
 * Only the streaming event union is defined here: it describes the SSE
 * transport, not the REST schema.
 */

import type {
  AssistantAgent as GeneratedAgent,
  AssistantAgentActivity as GeneratedAgentActivity,
  AssistantAgentStatusEnum as GeneratedAgentStatus,
  AssistantMemoryItem as GeneratedMemoryItem,
  AssistantMessage as GeneratedMessage,
  AssistantMode as GeneratedMode,
  AssistantModel as GeneratedModel,
  AssistantModelRef as GeneratedModelRef,
  AssistantNewMemory as GeneratedNewMemory,
  AssistantPermissionRequest as GeneratedPermission,
  RemoteStatus as GeneratedRemoteStatus,
  AssistantSession as GeneratedSession,
  AssistantSettings as GeneratedSettings,
  AssistantTask as GeneratedTask,
  AssistantTaskStatusEnum as GeneratedTaskStatus,
  AssistantTokenUsage as GeneratedTokenUsage,
  AssistantToolCall as GeneratedToolCall,
} from '@browseros/claw-api'

export type AssistantMode = GeneratedMode
export type AssistantModelRef = GeneratedModelRef
export type AssistantTokenUsage = GeneratedTokenUsage
export type AssistantSession = GeneratedSession
export type AssistantMessage = GeneratedMessage
export type AssistantToolCall = GeneratedToolCall
export type AssistantModel = GeneratedModel
export type AssistantSettings = GeneratedSettings
export type PermissionRequest = GeneratedPermission
export type MemoryItem = GeneratedMemoryItem
export type NewMemory = GeneratedNewMemory
export type AgentRecord = GeneratedAgent
export type AgentActivity = GeneratedAgentActivity
export type AgentStatus = GeneratedAgentStatus
export type TaskRecord = GeneratedTask
export type TaskStatus = GeneratedTaskStatus
export type RemoteStatus = GeneratedRemoteStatus

export type PermissionDecision = 'once' | 'always' | 'reject'

export type AssistantStreamEvent =
  | { type: 'connected' }
  | { type: 'text_started'; session_id: string; assistant_message_id?: string }
  | {
      type: 'text_delta'
      session_id: string
      assistant_message_id?: string
      ordinal?: number
      delta: string
    }
  | {
      type: 'text_ended'
      session_id: string
      assistant_message_id?: string
      text?: string
    }
  | { type: 'reasoning_started'; session_id: string }
  | { type: 'reasoning_delta'; session_id: string; delta: string }
  | { type: 'reasoning_ended'; session_id: string }
  | {
      type: 'tool_called'
      session_id: string
      tool_name?: string
      input?: unknown
      raw: unknown
    }
  | {
      type: 'tool_result'
      session_id: string
      tool_name?: string
      output?: unknown
      error?: string | null
      raw: unknown
    }
  | {
      type: 'permission_asked'
      session_id: string
      permission_id?: string
      tool_name?: string
      resources: string[]
      raw: unknown
    }
  | { type: 'completed'; session_id: string; raw: unknown }
  | { type: 'failed'; session_id: string; error: string; raw: unknown }
  | { type: 'interrupted'; session_id: string; raw: unknown }

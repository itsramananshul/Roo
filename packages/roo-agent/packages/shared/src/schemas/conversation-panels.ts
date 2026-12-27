/**
 * @license
 * Copyright 2025 BrowserOS
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { z } from 'zod'

export const ConversationRunStatusSchema = z.enum([
  'running',
  'completed',
  'aborted',
  'failed',
])

/**
 * Maps one browser tab's side panel to the conversation run it should display.
 * The server owns this assignment so clients never infer it from tool output.
 */
export const ConversationPanelAssignmentSchema = z.object({
  tabId: z.number().int(),
  conversationId: z.string(),
  runId: z.string(),
  status: ConversationRunStatusSchema,
  // A creation event, stable across turns. Routing updates never imply opening.
  autoOpenId: z.string().optional(),
})

/**
 * A tab a live run is actually working in: one it read, acted on, navigated or
 * opened during this run. Only these tabs show the "agent is working" glow;
 * panel routing alone (the tab a message was sent from, a tab from an earlier
 * turn) never does.
 */
export const ConversationWorkingTabSchema = z.object({
  tabId: z.number().int(),
  conversationId: z.string(),
  runId: z.string(),
})

/**
 * A conversation with a run in flight. Views showing that conversation (a
 * panel opened from history, the new-tab chat) follow the run without
 * routing, and need no poll to learn it started.
 */
export const ConversationRunningSchema = z.object({
  conversationId: z.string(),
  runId: z.string(),
})

/**
 * The server's complete current panel routing table. Every SSE message carries
 * all assignments, so a reconnect or heartbeat can repair missed client work
 * without replaying an event history.
 */
export const ConversationPanelAssignmentsSchema = z.object({
  assignments: z.array(ConversationPanelAssignmentSchema),
  /** Tabs running runs work in; absent is the same as none. */
  workingTabs: z.array(ConversationWorkingTabSchema).optional(),
  /** Conversations with a run in flight; absent is the same as none. */
  runningConversations: z.array(ConversationRunningSchema).optional(),
  /** Another number when the server itself has changed the scheduled runs. */
  scheduleRevision: z.number().optional(),
  /** Recently deleted conversations, so views still showing one leave it. */
  deletedConversations: z.array(z.string()).optional(),
})

export type ConversationRunStatus = z.infer<typeof ConversationRunStatusSchema>
export type ConversationPanelAssignment = z.infer<
  typeof ConversationPanelAssignmentSchema
>
export type ConversationWorkingTab = z.infer<
  typeof ConversationWorkingTabSchema
>
export type ConversationRunning = z.infer<typeof ConversationRunningSchema>
export type ConversationPanelAssignments = z.infer<
  typeof ConversationPanelAssignmentsSchema
>

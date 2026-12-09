/**
 * Native-agent (AI SDK) adapter for `mac_apps`.
 *
 * Offered only when the conversation is in Full access and the server runs
 * on macOS, like sandbox_exec. It is deliberately not served over /mcp to
 * ACP agents (Claude Code, Codex, OpenCode): the /mcp scope
 * (ServerToolScope) carries only the conversation id and browser context,
 * not the access mode, so it could not keep the tool out of Auto and Manual
 * conversations. Serving it there needs the lease to carry the access mode
 * first.
 *
 * Destructive controls are allowed when the user's latest message asked for
 * them; otherwise the user is asked to approve through the ask_user broker
 * (the same card the ask_user tool shows).
 */

import type { ChatAccessMode } from '@browseros/shared/schemas/agent'
import { type Tool, type ToolSet, tool } from 'ai'
import { askUserBroker } from '../../lib/ask-user/ask-user-broker'
import { executeWithMetrics, toModelOutput } from '../filesystem/utils'
import {
  MAC_APPS_DESCRIPTION,
  type MacAppsContext,
  macAppsInput,
  runMacApps,
} from './operations'
import { latestUserRequest } from './safety'

export interface MacAppsToolSetOptions {
  conversationId: string
  accessMode?: ChatAccessMode
  /** Test seam; defaults to the host platform. */
  platform?: NodeJS.Platform
}

export function macAppsToolNames(options: MacAppsToolSetOptions): string[] {
  const platform = options.platform ?? process.platform
  return options.accessMode === 'full' && platform === 'darwin'
    ? ['mac_apps']
    : []
}

/** Asks the user through the ask_user broker; Stop rejects, which counts as no. */
async function approveViaAskUser(
  conversationId: string,
  question: string,
  signal?: AbortSignal,
): Promise<boolean> {
  try {
    const { answer } = askUserBroker.ask(
      { conversationId, kind: 'approval', question },
      signal,
    )
    const response = await answer
    return response.kind === 'approval' && response.approved
  } catch {
    return false
  }
}

export function buildMacAppsToolSet(options: MacAppsToolSetOptions): ToolSet {
  if (macAppsToolNames(options).length === 0) return {}
  const { conversationId } = options
  const macApps: Tool = tool({
    description: MAC_APPS_DESCRIPTION,
    inputSchema: macAppsInput,
    // The AI SDK aborts this signal when the user stops the run.
    execute: (args, { abortSignal, messages }) => {
      const ctx: MacAppsContext = {
        conversationId,
        signal: abortSignal,
        userRequest: () => latestUserRequest(messages ?? []),
        requestApproval: (question, signal) =>
          approveViaAskUser(conversationId, question, signal),
      }
      return executeWithMetrics('mac_apps', () => runMacApps(args, ctx))
    },
    toModelOutput,
  })
  return { mac_apps: macApps }
}

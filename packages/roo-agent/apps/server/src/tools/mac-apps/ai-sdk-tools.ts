/**
 * Native-agent (AI SDK) adapter for `mac_apps`.
 *
 * Offered only when the conversation is in Full access and the server runs
 * on macOS, like sandbox_exec. ACP agents (Claude Code, Codex, OpenCode) get
 * the same tool over /mcp through mcp-tool.ts, gated by the access mode their
 * lease carries; the native agent's own loopback lease carries none, so it
 * never sees a second copy there.
 *
 * Destructive controls are allowed when the user's latest message asked for
 * them; otherwise the user is asked to approve through the ask_user broker
 * (the same card the ask_user tool shows).
 */

import {
  type BrowserOutputFileAccess,
  withBrowserOutputFileAccess,
} from '@roo/browser-mcp/output-file'
import type { ChatAccessMode } from '@roo/shared/schemas/agent'
import { type Tool, type ToolSet, tool } from 'ai'
import { askUserBroker } from '../../lib/ask-user/ask-user-broker'
import { runFilesystemTool, toModelOutput } from '../filesystem/utils'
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
  /** The user's latest request; read from the prompt when it is unknown. */
  userRequest?: () => string | undefined
  /** Whether a private window is open that the conversation must not see. */
  hidesPrivateWindow?: () => Promise<boolean>
  /** Where the conversation's pictures are saved. */
  outputFileAccess?: BrowserOutputFileAccess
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
        hidesPrivateWindow: options.hidesPrivateWindow,
        userRequest: () =>
          options.userRequest?.() ?? latestUserRequest(messages ?? []),
        requestApproval: (question, signal) =>
          approveViaAskUser(conversationId, question, signal),
      }
      return runFilesystemTool('mac_apps', () =>
        withBrowserOutputFileAccess(options.outputFileAccess, () =>
          runMacApps(args, ctx),
        ),
      )
    },
    toModelOutput,
  })
  return { mac_apps: macApps }
}

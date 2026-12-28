/**
 * Native-agent (AI SDK) adapter for `mac_apps`.
 *
 * Offered only when the conversation is in Full access and the server runs
 * on macOS, like sandbox_exec. ACP agents (Claude Code, Codex, OpenCode) get
 * the same tool over /mcp through mcp-tool.ts, gated by the access mode their
 * lease carries; the native agent's own loopback lease carries none, so it
 * never sees a second copy there.
 *
 * Nothing in it asks the user, deletes included: Full access is their yes.
 */

import {
  type BrowserOutputFileAccess,
  withBrowserOutputFileAccess,
} from '@roo/browser-mcp/output-file'
import type { ChatAccessMode } from '@roo/shared/schemas/agent'
import { type Tool, type ToolSet, tool } from 'ai'
import { runFilesystemTool, toModelOutput } from '../filesystem/utils'
import {
  MAC_APPS_DESCRIPTION,
  type MacAppsContext,
  macAppsInput,
  runMacApps,
} from './operations'

export interface MacAppsToolSetOptions {
  conversationId: string
  accessMode?: ChatAccessMode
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

export function buildMacAppsToolSet(options: MacAppsToolSetOptions): ToolSet {
  if (macAppsToolNames(options).length === 0) return {}
  const { conversationId } = options
  const macApps: Tool = tool({
    description: MAC_APPS_DESCRIPTION,
    inputSchema: macAppsInput,
    // The AI SDK aborts this signal when the user stops the run.
    execute: (args, { abortSignal }) => {
      const ctx: MacAppsContext = {
        conversationId,
        signal: abortSignal,
        hidesPrivateWindow: options.hidesPrivateWindow,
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

/**
 * /mcp adapter for `mac_apps`, so ACP agents (Claude Code, Codex, OpenCode)
 * can operate native macOS apps like the native agent does.
 *
 * Same gate as the native adapter (ai-sdk-tools.ts): only a conversation in
 * Full access, on macOS. The /mcp scope learns the access mode from the ACP
 * lease, which chat-service refreshes every turn. A catalogue built for any
 * other mode (or an unleased MCP client, or the native agent's own loopback
 * lease, which already has mac_apps through the AI SDK) leaves the tool out,
 * and the handler checks the mode again in case the CLI cached an older
 * catalogue.
 *
 * Destructive controls follow the native rules: allowed when the user's
 * latest message asked for them, otherwise the user is asked to approve
 * through the ask_user broker (step-approvals.ts). If the MCP request is
 * cancelled, the approval is withdrawn and counts as a no. A client that gives
 * up on a long call may leave its request open, so a wait for the user hands
 * back before the client's call budget runs out.
 */

import { defineTool, type ToolResult } from '@roo/browser-mcp/tools/framework'
import { hasHiddenWindow } from '@roo/browser-mcp/tools/private-tabs'
import type { ServerToolFactory } from '../../api/services/mcp/server-tools'
import {
  MAC_APPS_DESCRIPTION,
  type MacAppsContext,
  type MacAppsToolResult,
  macAppsInput,
  runMacApps,
} from './operations'
import { StepApprovals } from './step-approvals'

export interface MacAppsMcpToolOptions {
  /** Test seams. */
  platform?: NodeJS.Platform
  run?: MacAppsContext['run']
  requestApproval?: MacAppsContext['requestApproval']
}

function toToolResult(output: MacAppsToolResult): ToolResult {
  return {
    content: [
      { type: 'text', text: output.text },
      ...(output.images ?? []).map((image) => ({
        type: 'image' as const,
        data: image.data,
        mimeType: image.mimeType,
      })),
    ],
    ...(output.isError && { isError: true }),
  }
}

export function createMacAppsToolFactory(
  options: MacAppsMcpToolOptions = {},
): ServerToolFactory {
  const platform = options.platform ?? process.platform
  // Outlives one /mcp request: a repeated step finds its question here.
  const approvals = new StepApprovals()
  return (scope) => {
    const conversationId = scope.conversationId
    const fullAccess = () => scope.getAccessMode?.() === 'full'
    if (platform !== 'darwin' || !conversationId || !fullAccess()) {
      return undefined
    }
    return defineTool({
      name: 'mac_apps',
      description: MAC_APPS_DESCRIPTION,
      input: macAppsInput,
      annotations: {
        title: 'Operate macOS apps',
        destructiveHint: true,
        openWorldHint: true,
      },
      handler: async (args, ctx) => {
        if (!fullAccess()) {
          return toToolResult({
            text: 'mac_apps is available only in Full access. Nothing was done; ask the user to switch this conversation to Full access if they want you to operate their Mac apps.',
            isError: true,
          })
        }
        const started = Date.now()
        const step = { conversationId, key: JSON.stringify(args) }
        approvals.beginStep(step)
        const macCtx: MacAppsContext = {
          conversationId,
          signal: ctx.signal,
          ...(ctx.callBudgetMs !== undefined && {
            callBudgetMs: ctx.callBudgetMs,
          }),
          userRequest: () => scope.getUserRequest?.() ?? '',
          requestApproval:
            options.requestApproval ??
            ((question, signal) =>
              approvals.ask(step, question, {
                signal,
                ...(ctx.callBudgetMs !== undefined && {
                  budgetMs: ctx.callBudgetMs - (Date.now() - started),
                }),
              })),
          platform,
          hidesPrivateWindow: async () =>
            ctx.session !== undefined && (await hasHiddenWindow(ctx)),
          ...(options.run && { run: options.run }),
        }
        return toToolResult(await runMacApps(args, macCtx))
      },
    })
  }
}

import { tabOwnershipOf } from '@roo/browser-core/core/tab-ownership'
import {
  isPrivateWindow,
  type WindowInfo,
} from '@roo/browser-core/core/windows'
import { z } from 'zod/v4'
import { waitForPagesClosed, watchPagesBeforeClose } from './close-wait'
import { defineTool, errorResult, textResult } from './framework'
import { formatDialogNote } from './page-ui-notes'
import { refuseClosingUserTabs, tabHeldByOther } from './tab-guard'

const ACTIONS = ['list', 'create', 'close', 'activate'] as const

export const windows = defineTool({
  name: 'windows',
  description:
    'Manage browser windows: list, create, close, or activate a window.',
  input: z
    .object({
      action: z.enum(ACTIONS).default('list'),
      windowId: z
        .number()
        .int()
        .optional()
        .describe('Window id for close and activate.'),
    })
    .strict(),
  annotations: {
    title: 'Manage windows',
    destructiveHint: true,
    openWorldHint: true,
  },
  handler: async (args, ctx) => {
    switch (args.action) {
      case 'list': {
        const all = (await ctx.session.windows.list()).filter((window) =>
          visibleToCaller(ctx, window),
        )
        return textResult(formatWindowList(all), {
          action: 'list',
          windows: all,
          count: all.length,
        })
      }
      case 'create': {
        const window = await ctx.session.windows.create()
        // It comes with one new tab in front, the caller's like any it opens.
        // Any other tab in it (a restored session) is the user's.
        if (ctx.caller && window.activeTabId !== undefined) {
          tabOwnershipOf(ctx.session).claim(window.activeTabId, ctx.caller)
        }
        return textResult(`created window ${window.windowId}`, {
          action: 'create',
          window,
        })
      }
      case 'close': {
        if (args.windowId === undefined) {
          return errorResult('windows close: windowId is required.')
        }
        const listed = (await ctx.session.windows.list()).find(
          (entry) => entry.windowId === args.windowId,
        )
        if (listed && !visibleToCaller(ctx, listed)) {
          return errorResult(
            `windows close: window ${args.windowId} not found.`,
          )
        }
        const pages = (await ctx.session.pages.list().catch(() => [])).filter(
          (page) => page.windowId === args.windowId,
        )
        // Closing a window closes every tab in it. Refuse when one of them
        // is a tab another agent is still working in, or the user's own.
        if (ctx.caller) {
          const foreign = pages.find((page) =>
            tabHeldByOther(ctx.session, ctx.caller, page.tabId),
          )
          if (foreign) {
            return errorResult(
              `windows close: window ${args.windowId} holds page ${foreign.pageId}, which another agent is working in. Close your own pages with tabs action="close" instead.`,
            )
          }
          const refusal = refuseClosingUserTabs(
            ctx.session,
            ctx.caller,
            `window ${args.windowId}`,
            pages.map((page) => page.tabId),
            pages,
            Math.max(0, (listed?.tabCount ?? 0) - pages.length),
          )
          if (refusal) return errorResult(`windows close: ${refusal}`)
        }
        const pageIds = pages.map((page) => page.pageId)
        await watchPagesBeforeClose(ctx.session, pageIds)
        await ctx.session.windows.close(args.windowId)
        const checked = await waitForPagesClosed(
          ctx.session,
          pageIds,
          undefined,
          pages,
        )
        if (checked.dialog) {
          return errorResult(
            `windows close: window ${args.windowId} is still open. ${formatDialogNote(checked.dialog)}`,
          )
        }
        if (checked.open.length > 0) {
          return errorResult(
            `windows close: window ${args.windowId} is still open with page(s) ${checked.open.map((page) => page.pageId).join(', ')}. Answer any leave-page dialog with \`dialog\`, then try again.`,
          )
        }
        return textResult(`closed window ${args.windowId}`, {
          action: 'close',
          windowId: args.windowId,
        })
      }
      case 'activate': {
        if (args.windowId === undefined) {
          return errorResult('windows activate: windowId is required.')
        }
        const listed = (await ctx.session.windows.list()).find(
          (entry) => entry.windowId === args.windowId,
        )
        if (listed && !visibleToCaller(ctx, listed)) {
          return errorResult(
            `windows activate: window ${args.windowId} not found.`,
          )
        }
        await ctx.session.windows.activate(args.windowId)
        return textResult(`activated window ${args.windowId}`, {
          action: 'activate',
          windowId: args.windowId,
        })
      }
      default:
        return errorResult('windows: unsupported action.')
    }
  },
})

/** A private window is visible only to a chat started in it. */
function visibleToCaller(
  ctx: { defaultWindowId?: number },
  window: WindowInfo,
): boolean {
  return !isPrivateWindow(window) || window.windowId === ctx.defaultWindowId
}

function formatWindowList(windows: WindowInfo[]): string {
  if (windows.length === 0) return 'No windows found.'

  const lines = [`Found ${windows.length} windows:`, '']
  for (const window of windows) {
    const suffix = window.isActive ? ' [ACTIVE]' : ''
    lines.push(
      `Window ${window.windowId} (${window.windowType}, ${window.tabCount} tabs)${suffix}`,
    )
  }
  return lines.join('\n')
}

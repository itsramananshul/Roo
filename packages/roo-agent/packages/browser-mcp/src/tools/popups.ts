import type { PopupRecord } from '@roo/browser-core/core/page-ui'
import { PageStillOpenError } from '@roo/browser-core/core/pages'
import type { BrowserSession } from '@roo/browser-core/core/session'
import { z } from 'zod/v4'
import { defineTool, errorResult, textResult } from './framework'
import { pageUiOf } from './page-ui-notes'
import { visibleToCaller } from './private-tabs'
import { LEAVE_DIALOG_HINT, pageHeldByOther } from './tab-guard'

/**
 * `popups`: tabs and windows that pages opened (window.open, target=_blank,
 * form targets). PageUiTracker pairs the opener's Page.windowOpen with the
 * root Target.targetCreated (openerId) for the new tab; this module maps the
 * new target to a stable page id so other tools can use it.
 */

export interface ResolvedPopup {
  popup: PopupRecord
  pageId?: number
  url: string
}

/** Maps popup targets to page ids (one Browser.getTabs round trip). */
export async function resolvePopups(
  session: BrowserSession,
  popups: PopupRecord[],
): Promise<ResolvedPopup[]> {
  if (popups.length === 0) return []
  const pages = await session.pages.list().catch(() => [])
  return popups.map((popup) => {
    const page = popup.targetId
      ? pages.find((info) => info.targetId === popup.targetId)
      : undefined
    return {
      popup,
      ...(page && { pageId: page.pageId }),
      url: page?.url || popup.url,
    }
  })
}

export const popups = defineTool({
  name: 'popups',
  description:
    'Tabs and windows that pages opened by themselves (window.open, links with target=_blank). act already reports "Opened tab N" when an action opens one; use the page id it gives with any tool, or `tabs` focus to show it. `list` shows recent popups with their page ids; `close` closes one popup page (only pages listed here). Popups opened before the agent touched the opener page are not tracked.',
  input: z
    .object({
      action: z.enum(['list', 'close']).default('list'),
      page: z
        .number()
        .int()
        .optional()
        .describe('For close: the popup page id from list.'),
    })
    .strict(),
  annotations: {
    title: 'Page popups',
    readOnlyHint: false,
    destructiveHint: true,
  },
  handler: async (args, ctx) => {
    const tracker = pageUiOf(ctx.session)
    if (!tracker) {
      return errorResult('popups: browser UI tracking is unavailable.')
    }
    await tracker.ensureTargetDiscovery().catch(() => {})
    const resolved = await resolvePopups(ctx.session, tracker.recentPopups())

    const isVisible = (pageId: number) => {
      const info = ctx.session.pages.getInfo?.(pageId)
      return !info || visibleToCaller(ctx, info)
    }

    if (args.action === 'list') {
      // Popups of another running agent's tabs are that agent's.
      const live = resolved.filter(
        (entry) =>
          entry.pageId !== undefined &&
          isVisible(entry.pageId) &&
          !pageHeldByOther(ctx.session, ctx.caller, entry.pageId) &&
          (entry.popup.openerPageId === undefined ||
            !pageHeldByOther(
              ctx.session,
              ctx.caller,
              entry.popup.openerPageId,
            )),
      )
      return textResult(
        live.length
          ? live
              .map(
                (entry) =>
                  `[${entry.pageId}] ${JSON.stringify(entry.url)} opened by page ${entry.popup.openerPageId ?? '?'}`,
              )
              .join('\n')
          : 'No open popups from pages the agent has used.',
        {
          popups: live.map((entry) => ({
            page: entry.pageId,
            url: entry.url,
            ...(entry.popup.openerPageId !== undefined && {
              opener: entry.popup.openerPageId,
            }),
          })),
        },
      )
    }

    if (args.page === undefined) {
      return errorResult('popups close: page is required.')
    }
    if (!resolved.some((entry) => entry.pageId === args.page)) {
      return errorResult(
        `popups close: page ${args.page} is not a popup a page opened. Use popups list, or tabs close for other tabs.`,
      )
    }
    try {
      await ctx.session.pages.close(args.page)
    } catch (error) {
      if (error instanceof PageStillOpenError && error.askingToLeave) {
        return errorResult(
          `popups close: ${error.message} ${LEAVE_DIALOG_HINT}`,
        )
      }
      throw error
    }
    return textResult(`Closed popup page ${args.page}.`, {
      page: args.page,
      closed: true,
    })
  },
})

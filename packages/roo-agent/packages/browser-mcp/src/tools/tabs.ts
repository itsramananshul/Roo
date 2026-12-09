import {
  describeOwner,
  type TabOwnerView,
  tabOwnershipOf,
} from '@roo/browser-core/core/tab-ownership'
import { z } from 'zod/v4'
import {
  defineTool,
  errorResult,
  type ToolContext,
  textResult,
} from './framework'
import { releaseTabLive } from './tab-guard'

export const tabs = defineTool({
  name: 'tabs',
  description:
    "Manage browser tabs. `list` returns every open page, `active` shows the current front page, `new` opens a fresh page, `focus` switches the user's view to a page (selects its tab and brings its window to the front), and `close` closes a page, `release` gives a page you opened back to the user when you no longer need it, and `handoff` gives it back as a result the user should look at or finish (it stays open). Each page in `list` shows its owner: `yours` (opened by you or handed to you), `user` (the user's own tab: read it, but do not drive it unless the user hands it over) or another agent's (never touch it). Use `focus` when the user asks to see or be taken to a page, or when the result you produced is a page they should look at; do not yank the view away while the user is working elsewhere without a reason. When a task would disrupt a tab the user is actively using, prefer cloning it: copy its URL from `list` into `tabs new`, then work in the new page.",
  input: z
    .object({
      action: z
        .enum(['list', 'active', 'new', 'focus', 'close', 'release', 'handoff'])
        .default('list'),
      url: z
        .string()
        .optional()
        .describe('URL for action="new" (defaults to about:blank).'),
      background: z
        .boolean()
        .default(true)
        .describe('Open without stealing focus for action="new".'),
      page: z
        .number()
        .int()
        .optional()
        .describe(
          'Page id for action="focus", "close", "release" or "handoff".',
        ),
    })
    .strict(),
  annotations: {
    title: 'Manage tabs',
    destructiveHint: true,
    openWorldHint: true,
  },
  handler: async (args, ctx) => {
    switch (args.action) {
      case 'list': {
        const pages = await ctx.session.pages.list()
        const ownership = tabOwnershipOf(ctx.session)
        ownership.retainOnly(pages.map((p) => p.tabId))
        const owners = pages.map((p) => ownership.view(p.tabId, ctx.caller))
        const lines = pages.map((p, i) =>
          formatPageLine(p, ctx.caller ? owners[i] : undefined),
        )
        return textResult(lines.join('\n') || '(no open pages)', {
          pages: pages.map((p, i) => ({
            page: p.pageId,
            url: p.url,
            title: p.title,
            ...(ctx.caller && { owner: ownerField(owners[i]) }),
          })),
        })
      }
      case 'active': {
        const page = await ctx.session.pages.getActive()
        if (!page) {
          return errorResult('tabs active: no active page found.')
        }
        const owner = ctx.caller
          ? tabOwnershipOf(ctx.session).view(page.tabId, ctx.caller)
          : undefined
        return textResult(`Active page: ${formatPageLine(page, owner)}`, {
          action: 'active',
          page,
        })
      }
      case 'new': {
        const page = await ctx.session.pages.newPage(
          args.url ?? 'about:blank',
          {
            background: args.background,
            windowId: ctx.defaultWindowId,
            tabGroupId: ctx.defaultTabGroupId,
          },
        )
        return textResult(`opened page ${page}`, { page })
      }
      case 'focus': {
        if (args.page === undefined) {
          return errorResult('tabs focus: page is required.')
        }
        const page = await ctx.session.pages.activate(args.page)
        return textResult(`Now showing the user: ${formatPageLine(page)}`, {
          action: 'focus',
          page: page.pageId,
        })
      }
      case 'close': {
        if (args.page === undefined) {
          return errorResult('tabs close: page is required.')
        }
        const closing = ctx.session.pages.getInfo(args.page)
        await ctx.session.pages.close(args.page)
        if (closing) tabOwnershipOf(ctx.session).forget(closing.tabId)
        return textResult(`closed page ${args.page}`, { page: args.page })
      }
      case 'release':
      case 'handoff': {
        if (args.page === undefined) {
          return errorResult(`tabs ${args.action}: page is required.`)
        }
        return await giveBack(ctx, args.page, args.action)
      }
      default:
        return errorResult('tabs: unsupported action.')
    }
  },
})

function formatPageLine(
  page: { pageId: number; url: string; title?: string },
  owner?: TabOwnerView,
) {
  const base = `[${page.pageId}] ${page.url}${page.title ? ` (${page.title})` : ''}`
  return owner ? `${base} [owner: ${describeOwner(owner)}]` : base
}

function ownerField(view: TabOwnerView | undefined): string {
  if (!view) return 'unknown'
  if (view.kind === 'you') return 'you'
  if (view.kind === 'agent') return 'other-agent'
  return view.claim?.mark === 'handoff' ? 'user-handoff' : 'user'
}

/**
 * `release`/`handoff`: the caller gives one of its tabs back to the user. The
 * tab keeps running; it simply stops being the agent's, so the agent (and
 * every other agent) needs a new hand-over to drive it again.
 */
async function giveBack(
  ctx: ToolContext,
  pageId: number,
  mark: 'release' | 'handoff',
) {
  if (!ctx.caller) {
    return errorResult(
      `tabs ${mark}: only an agent session owns tabs; nothing to give back.`,
    )
  }
  const info =
    ctx.session.pages.getInfo(pageId) ??
    (await ctx.session.pages.list()).find((p) => p.pageId === pageId)
  if (!info) return errorResult(`tabs ${mark}: unknown page ${pageId}.`)
  const done = tabOwnershipOf(ctx.session).mark(
    info.tabId,
    ctx.caller,
    mark === 'release' ? 'released' : 'handoff',
  )
  if (!done) {
    return errorResult(
      `tabs ${mark}: page ${pageId} is not yours, so there is nothing to give back.`,
    )
  }
  await releaseTabLive(ctx.session, pageId)
  return textResult(
    mark === 'release'
      ? `Released page ${pageId} to the user; you no longer drive it.`
      : `Handed page ${pageId} off to the user; it stays open for them and you no longer drive it.`,
    { page: pageId, owner: mark === 'release' ? 'user' : 'user-handoff' },
  )
}

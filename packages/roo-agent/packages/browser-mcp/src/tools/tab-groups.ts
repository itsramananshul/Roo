import type { TabGroup } from '@roo/browser-core/tab-groups'
import { z } from 'zod/v4'
import { waitForPagesClosed, watchPagesBeforeClose } from './close-wait'
import {
  defineTool,
  errorResult,
  type ToolContext,
  type ToolResult,
  textResult,
} from './framework'
import { formatDialogNote } from './page-ui-notes'
import { visibleToCaller } from './private-tabs'
import {
  otherAgentRefusal,
  pageHeldByOther,
  refuseClosingUserTabs,
  tabHeldByOther,
} from './tab-guard'

const TAB_GROUP_COLORS = [
  'grey',
  'blue',
  'red',
  'yellow',
  'green',
  'pink',
  'purple',
  'cyan',
  'orange',
] as const

interface TabGroupWithPages extends Omit<TabGroup, 'tabIds'> {
  pageIds: number[]
}

/**
 * Grouping, ungrouping or closing moves or kills tabs, so a caller may not do
 * it to a tab another agent is working in (another run's own group included),
 * and closes the user's own tabs only with their approval.
 * Reading the list is always allowed.
 */
async function refuseTabs(
  args: { action: string; pages?: number[]; groupId?: string },
  ctx: ToolContext,
): Promise<ToolResult | undefined> {
  if (args.action === 'list') return undefined
  if (!ctx.caller) return await refuseHiddenGroup(args, ctx)
  if (args.pages?.length) {
    await ctx.session.pages.list()
    const foreign = args.pages.find((pageId) =>
      pageHeldByOther(ctx.session, ctx.caller, pageId),
    )
    if (foreign !== undefined) {
      return errorResult(
        otherAgentRefusal(ctx.session, `tab_groups ${args.action}`, foreign),
      )
    }
  }
  if (!args.groupId) return undefined
  const { groups } = (await ctx.session.cdp('Browser.getTabGroups')) as {
    groups: TabGroup[]
  }
  const hidden = await refuseHiddenGroup(args, ctx, groups)
  if (hidden) return hidden
  const group = groups.find((g) => g.groupId === args.groupId)
  const foreignTab = group?.tabIds.find((tabId) =>
    tabHeldByOther(ctx.session, ctx.caller, tabId),
  )
  if (foreignTab !== undefined) {
    return errorResult(
      `tab_groups ${args.action}: group ${args.groupId} holds tabs another agent is working in. Group your own pages in a group of your own.`,
    )
  }
  if (args.action !== 'close' || !group) return undefined
  const refusal = refuseClosingUserTabs(
    ctx.session,
    ctx.caller,
    `group ${args.groupId}`,
    group.tabIds,
    await ctx.session.pages.list(),
  )
  return refusal ? errorResult(`tab_groups close: ${refusal}`) : undefined
}

/** A group in a private window hidden from the caller counts as unknown. */
async function refuseHiddenGroup(
  args: { action: string; groupId?: string },
  ctx: ToolContext,
  groups?: TabGroup[],
): Promise<ToolResult | undefined> {
  if (!args.groupId) return undefined
  const pages = await ctx.session.pages.list()
  if (pages.every((page) => visibleToCaller(ctx, page))) return undefined
  const known =
    groups ??
    ((await ctx.session.cdp('Browser.getTabGroups')) as { groups: TabGroup[] })
      .groups
  const named = known.filter((group) => group.groupId === args.groupId)
  return (await withoutHiddenGroups(ctx, named)).length < named.length
    ? errorResult(
        `tab_groups ${args.action}: unknown group ${args.groupId}. Use action="list" to see the groups.`,
      )
    : undefined
}

/** Groups in a private window the caller must not know of are left out. */
async function withoutHiddenGroups(
  ctx: ToolContext,
  groups: TabGroup[],
): Promise<TabGroup[]> {
  if (groups.length === 0) return groups
  const hidden = new Set(
    (await ctx.session.pages.list())
      .filter((page) => !visibleToCaller(ctx, page))
      .map((page) => page.tabId),
  )
  return groups.filter(
    (group) => !group.tabIds.some((tabId) => hidden.has(tabId)),
  )
}

function formatGroup(group: TabGroupWithPages): string {
  const collapsed = group.collapsed ? ' [COLLAPSED]' : ''
  const pages = group.pageIds.length ? group.pageIds.join(', ') : '(none)'
  return `[${group.groupId}] "${group.title || '(unnamed)'}" (${group.color})${collapsed} pages: ${pages}`
}

export const tab_groups = defineTool({
  name: 'tab_groups',
  description:
    'Manage tab groups: list groups, group pages, update a group (title/color/collapsed), ungroup pages, or close a group. Page ids come from the tabs tool.',
  input: z
    .object({
      action: z
        .enum(['list', 'create', 'update', 'ungroup', 'close'])
        .default('list'),
      pages: z
        .array(z.number().int())
        .optional()
        .describe('Page ids for action="create" or "ungroup".'),
      groupId: z
        .string()
        .optional()
        .describe(
          'Group id. Required for "update"/"close". Optional on "create" to add pages to an existing group.',
        ),
      title: z
        .string()
        .optional()
        .describe('Group title for "create"/"update".'),
      color: z
        .enum(TAB_GROUP_COLORS)
        .optional()
        .describe('Group color for "update".'),
      collapsed: z
        .boolean()
        .optional()
        .describe('Collapse/expand the group for "update".'),
    })
    .strict(),
  annotations: {
    title: 'Manage tab groups',
    destructiveHint: true,
    openWorldHint: true,
  },
  handler: async (args, ctx) => {
    const { pages } = ctx.session

    // The tools speak page ids; the CDP tab-group API speaks tab ids. Convert in both directions.
    // Reconcile the registry first so freshly opened pages resolve, matching the legacy facade.
    const toTabIds = async (pageIds: number[]): Promise<number[]> => {
      await pages.list()
      return pageIds.map((pageId) => {
        const info = pages.getInfo(pageId)
        if (!info) {
          throw new Error(
            `Unknown page ${pageId}. Use the tabs tool to list pages.`,
          )
        }
        return info.tabId
      })
    }

    const toPageIds = async (tabIds: number[]): Promise<number[]> => {
      const tabToPage = await pages.resolveTabIds(tabIds)
      return tabIds
        .map((tabId) => tabToPage.get(tabId))
        .filter((id): id is number => id !== undefined)
    }

    const withPages = async (group: TabGroup): Promise<TabGroupWithPages> => {
      const { tabIds, ...rest } = group
      return { ...rest, pageIds: await toPageIds(tabIds) }
    }

    const refusal = await refuseTabs(args, ctx)
    if (refusal) return refusal

    switch (args.action) {
      case 'list': {
        const { groups } = (await ctx.session.cdp('Browser.getTabGroups')) as {
          groups: TabGroup[]
        }
        const shown = await withoutHiddenGroups(ctx, groups)
        const resolved = await Promise.all(shown.map(withPages))
        const text = resolved.length
          ? resolved.map(formatGroup).join('\n')
          : '(no tab groups)'
        return textResult(text, { groups: resolved, count: resolved.length })
      }

      case 'create': {
        if (!args.pages?.length) {
          return errorResult('tab_groups create: pages is required.')
        }
        // addTabsToGroup only accepts groupId + tabIds, so title would be silently dropped here.
        if (args.groupId && args.title !== undefined) {
          return errorResult(
            'tab_groups create: title cannot be set when adding pages to an existing groupId; use action="update" to rename.',
          )
        }
        const tabIds = await toTabIds(args.pages)
        const params = args.groupId
          ? { groupId: args.groupId, tabIds }
          : {
              tabIds,
              ...(args.title !== undefined && { title: args.title }),
            }
        const method = args.groupId
          ? 'Browser.addTabsToGroup'
          : 'Browser.createTabGroup'
        const { group } = (await ctx.session.cdp(method, params)) as {
          group: TabGroup
        }
        const resolved = await withPages(group)
        return textResult(`grouped into ${formatGroup(resolved)}`, {
          group: resolved,
        })
      }

      case 'update': {
        if (!args.groupId) {
          return errorResult('tab_groups update: groupId is required.')
        }
        if (
          args.title === undefined &&
          args.color === undefined &&
          args.collapsed === undefined
        ) {
          return errorResult(
            'tab_groups update: provide at least one of title, color, or collapsed.',
          )
        }
        const { group } = (await ctx.session.cdp('Browser.updateTabGroup', {
          groupId: args.groupId,
          ...(args.title !== undefined && { title: args.title }),
          ...(args.color !== undefined && { color: args.color }),
          ...(args.collapsed !== undefined && { collapsed: args.collapsed }),
        })) as { group: TabGroup }
        const resolved = await withPages(group)
        return textResult(`updated ${formatGroup(resolved)}`, {
          group: resolved,
        })
      }

      case 'ungroup': {
        if (!args.pages?.length) {
          return errorResult('tab_groups ungroup: pages is required.')
        }
        const tabIds = await toTabIds(args.pages)
        await ctx.session.cdp('Browser.removeTabsFromGroup', { tabIds })
        return textResult(`ungrouped ${args.pages.length} page(s)`, {
          pageIds: args.pages,
          count: args.pages.length,
        })
      }

      case 'close': {
        if (!args.groupId) {
          return errorResult('tab_groups close: groupId is required.')
        }
        const groupPages = (
          await ctx.session.pages.list().catch(() => [])
        ).filter((page) => page.groupId === args.groupId)
        const pageIds = groupPages.map((page) => page.pageId)
        await watchPagesBeforeClose(ctx.session, pageIds)
        await ctx.session.cdp('Browser.closeTabGroup', {
          groupId: args.groupId,
        })
        const checked = await waitForPagesClosed(
          ctx.session,
          pageIds,
          undefined,
          groupPages,
        )
        if (checked.dialog) {
          return errorResult(
            `tab_groups close: group ${args.groupId} is still open. ${formatDialogNote(checked.dialog)}`,
          )
        }
        if (checked.open.length > 0) {
          return errorResult(
            `tab_groups close: group ${args.groupId} is still open with page(s) ${checked.open.map((page) => page.pageId).join(', ')}. Answer any leave-page dialog with \`dialog\`, then try again.`,
          )
        }
        return textResult(`closed tab group ${args.groupId} and all its tabs`, {
          groupId: args.groupId,
        })
      }
    }
  },
})

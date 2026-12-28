import type { PageInfo } from '@roo/browser-core/core/pages'
import {
  describeOwner,
  type TabOwnerView,
  tabOwnershipOf,
} from '@roo/browser-core/core/tab-ownership'
import { z } from 'zod/v4'
import { removeLogpoint } from './console-logpoints'
import { type DownloadRecord, downloadsOf } from './downloads-tracker'
import { clearPageEmulation } from './emulate'
import {
  defineTool,
  errorResult,
  type ToolContext,
  type ToolResult,
  textResult,
} from './framework'
import { closeOrStay } from './leave-dialog'
import { networkCaptureFor, stopNetworkCapture } from './network-capture'
import { clearRoutes } from './network-route'
import { findPageMonitor } from './page-monitor'
import { stopRecordingTrace, TRACE_HANDOFF_FLUSH_WAIT_MS } from './performance'
import { frontPage, visibleToCaller } from './private-tabs'
import { endPageWork } from './run-end'
import {
  CLOSE_APPROVAL_HINT,
  checkTabDrive,
  claimOwnPopups,
  FULL_CLOSE_HINT,
  LEAVE_DIALOG_HINT,
  openerTabId,
  releaseTabLive,
} from './tab-guard'

export const tabs = defineTool({
  name: 'tabs',
  description:
    "Manage browser tabs. `list` returns every open page, `active` shows your current page (the tab your task started on, else the page you used last, else the browser's front page), `new` opens a fresh page in the background (the user's view never changes), `show` takes the user to a page (selects its tab and brings its window to the front; `focus` is the same): one of yours, or one of the user's own tabs (for example when they ask to be taken to it), never another agent's, `close` closes pages (`page`, or several at once with `pages`): your own, and the user's own tabs only when the user asked you to close them and approved it (ask once with ask_user kind `approval` and `close_pages` listing every page to close, then close them here), `release` gives a page you opened back to the user when you no longer need it, and `handoff` gives it back as a result the user should look at or finish (it stays open). Each page in `list` shows its owner: `yours` (opened by you or handed to you), `user` (the user's own tab: read it, but do not drive it unless the user hands it over) or another agent's (never touch it). Work in background pages; use `show` (with a short `reason`) only when seeing the page helps the user: a result to look at, a step they must do themselves (login, payment, captcha), or when they ask to see it. Do not bounce the user between tabs. When a task would disrupt a tab the user is actively using, prefer cloning it: copy its URL from `list` into `tabs new`, then work in the new page.",
  fullAccessDescription:
    "Manage browser tabs. `list` returns every open page, `active` shows your current page (the tab your task started on, else the page you used last, else the browser's front page), `new` opens a fresh page in the background (the user's view never changes), `show` takes the user to a page (selects its tab and brings its window to the front; `focus` is the same): one of yours, or one of the user's own tabs (for example when they want to be taken to it), never another agent's, `close` closes pages (`page`, or several at once with `pages`): your own, and the user's own tabs too when the task needs it (in Full access close them yourself with tabs action=\"close\"), `release` gives a page you opened back to the user when you no longer need it, and `handoff` gives it back as a result the user should look at or finish (it stays open). Each page in `list` shows its owner: `yours` (opened by you or handed to you), `user` (the user's own tab: read it, or drive it when the task needs it) or another agent's (never touch it). Work in background pages; use `show` (with a short `reason`) only when seeing the page helps the user: a result to look at, a step they must do themselves (login, payment, captcha), or when they want to see it. Do not bounce the user between tabs. When a task would disrupt a tab the user is actively using, prefer cloning it: copy its URL from `list` into `tabs new`, then work in the new page.",
  input: z
    .object({
      action: z
        .enum([
          'list',
          'active',
          'new',
          'show',
          'focus',
          'close',
          'release',
          'handoff',
        ])
        .default('list'),
      url: z
        .string()
        .optional()
        .describe('URL for action="new" (defaults to about:blank).'),
      background: z
        .boolean()
        .default(true)
        .describe(
          'Ignored: action="new" always opens in the background. Use action="show" to take the user there.',
        ),
      page: z
        .number()
        .int()
        .optional()
        .describe(
          'Page id for action="show", "focus", "close", "release" or "handoff".',
        ),
      pages: z
        .array(z.number().int())
        .max(500)
        .optional()
        .describe('For action="close": several page ids to close at once.'),
      reason: z
        .string()
        .max(200)
        .optional()
        .describe(
          'For action="show": a few words on why the user should look, e.g. "your order summary" or "needs your login".',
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
        const allPages = await ctx.session.pages.list({ includeHidden: true })
        const ownership = tabOwnershipOf(ctx.session)
        ownership.retainOnly(allPages.map((p) => p.tabId))
        claimOwnPopups(ctx.session, ctx.caller)
        const pages = allPages.filter(
          (p) => !p.hidden && visibleToCaller(ctx, p),
        )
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
        // With many tasks at once, the browser's front tab is whatever the
        // user (or a `show` of another run) last brought forward. A caller's
        // own current page comes first, so concurrent runs never pick up each
        // other's page from here.
        const own = ctx.caller ? await callerCurrentPage(ctx) : undefined
        const page = own?.page ?? (await frontPage(ctx))
        if (!page) {
          return errorResult('tabs active: no active page found.')
        }
        const owner = ctx.caller
          ? tabOwnershipOf(ctx.session).view(page.tabId, ctx.caller)
          : undefined
        const label =
          own?.source === 'task'
            ? 'Your current page (the tab this task started on)'
            : own?.source === 'recent'
              ? 'Your current page (the page you used last)'
              : 'Active page'
        return textResult(`${label}: ${formatPageLine(page, owner)}`, {
          action: 'active',
          page,
          ...(ctx.caller && { source: own?.source ?? 'front' }),
        })
      }
      case 'new': {
        const url = args.url ?? 'about:blank'
        const invalid = newTabUrlError(url)
        if (invalid) return errorResult(`tabs new: ${invalid}`)
        return await openNewPage(
          ctx,
          url,
          ctx.defaultWindowId,
          ctx.defaultTabGroupId,
        )
      }
      case 'show':
      case 'focus': {
        if (args.page === undefined) {
          return errorResult(`tabs ${args.action}: page is required.`)
        }
        return await showPage(ctx, args.page, args.action, args.reason)
      }
      case 'close': {
        const ids = [
          ...new Set([
            ...(args.page === undefined ? [] : [args.page]),
            ...(args.pages ?? []),
          ]),
        ]
        if (ids.length === 0) {
          return errorResult('tabs close: page or pages is required.')
        }
        return await closePages(ctx, ids)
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

const NEW_PAGE_SETTLE_MS = 80
const NEW_PAGE_POLL_MS = 20
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/** Opens a tab and says when it became a download instead of a page. */
async function openNewPage(
  ctx: ToolContext,
  url: string,
  windowId: number | undefined,
  tabGroupId: string | undefined,
): Promise<ToolResult> {
  const downloads = downloadsOf(ctx.session)
  await downloads?.ensureEvents().catch(() => {})
  const cursor = downloads?.cursor()
  let page: number | undefined
  let failure: unknown
  try {
    page = await ctx.session.pages.newPage(url, {
      // The user's view never changes on its own; `show` is the
      // explicit way to take them to a page.
      background: true,
      windowId,
      tabGroupId,
    })
  } catch (error) {
    failure = error
  }
  const pagesApi = ctx.session.pages
  const tabId =
    page !== undefined && typeof pagesApi.getInfo === 'function'
      ? pagesApi.getInfo(page)?.tabId
      : undefined
  const accept = (record: DownloadRecord) => {
    if (!downloads) return false
    if (tabId === undefined) return true
    const origin = downloads.originTab(record)
    return origin === undefined || origin === tabId
  }
  let download = downloads?.since(cursor ?? 0, accept)[0]
  if (!download && cursor !== undefined) {
    for (
      let waited = 0;
      waited < NEW_PAGE_SETTLE_MS;
      waited += NEW_PAGE_POLL_MS
    ) {
      await sleep(NEW_PAGE_POLL_MS)
      download = downloads?.since(cursor, accept)[0]
      if (download) break
    }
  }
  if (download) {
    // A download tab closes at once: drop the stale registration and claim.
    if (page !== undefined) {
      await ctx.session.pages.list().catch(() => undefined)
    }
    return textResult(
      `tabs new: no page opened; the file downloads instead. Download started: ${JSON.stringify(download.suggestedFilename)} (guid ${download.guid}, ${download.state}). Use \`downloads\` action="wait" to get the saved file.`,
      {
        downloads: [
          {
            guid: download.guid,
            filename: download.suggestedFilename,
            state: download.state,
          },
        ],
      },
    )
  }
  if (failure) throw failure
  if (page === undefined) {
    return errorResult('tabs new: no page was opened.')
  }
  const open =
    typeof pagesApi.refresh === 'function'
      ? await pagesApi.refresh(page).catch(() => undefined)
      : typeof pagesApi.getInfo === 'function'
        ? pagesApi.getInfo(page)
        : true
  if (!open) {
    return errorResult(
      `tabs new: the tab for ${JSON.stringify(url)} closed before it could be used. It may have started a download.`,
    )
  }
  return textResult(`opened page ${page}: ${url}`, { page })
}

const NEW_TAB_PROTOCOLS = new Set([
  'http:',
  'https:',
  'file:',
  'about:',
  'chrome:',
  'chrome-extension:',
  'data:',
  'blob:',
  'view-source:',
])

function newTabUrlError(url: string): string | undefined {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return `${JSON.stringify(url)} is not a full URL. Give an address with its scheme, such as https://example.com.`
  }
  if (!NEW_TAB_PROTOCOLS.has(parsed.protocol)) {
    return `${JSON.stringify(url)} is not a valid web address; give a full URL with its scheme, such as https://example.com.`
  }
  return undefined
}

const USER_ANSWERS_LEAVE =
  "It is the user's own tab: tell them, so they can choose there whether to leave or stay."

/**
 * `close`: closes each page the caller may close: its own (or handed-over)
 * pages, and user tabs the user approved closing through ask_user
 * `close_pages`. Another agent's tab is never closed. Callers without an
 * identity (in-process helpers) close anything.
 */
async function closePages(ctx: ToolContext, ids: number[]) {
  const ownership = tabOwnershipOf(ctx.session)
  const fullAccess = ctx.fullAccess === true || ctx.caller?.fullAccess === true
  const closed: number[] = []
  const refused: string[] = []
  for (const pageId of ids) {
    const refreshed = ctx.session.pages.refresh
      ? await ctx.session.pages.refresh(pageId).catch(() => undefined)
      : undefined
    const info =
      refreshed ??
      ctx.session.pages.getInfo(pageId) ??
      (await ctx.session.pages.list()).find((p) => p.pageId === pageId)
    // A tab of the user keeps their unsaved work, also after the agent worked
    // in it: only one the agent opened itself is its own to lose.
    const users =
      ctx.caller && info && !ownership.openedBy(info.tabId, ctx.caller)
    if (ctx.caller && info && typeof info.tabId === 'number') {
      const approved =
        !ownership.heldByOther(info.tabId, ctx.caller) &&
        ownership.takeCloseGrant(info.tabId, ctx.caller, info.url)
      if (!approved) {
        const refusal = await checkTabDrive(ctx.session, ctx.caller, pageId)
        if (refusal) {
          const hint = fullAccess
            ? FULL_CLOSE_HINT
            : `${CLOSE_APPROVAL_HINT} them with tabs action="close".`
          refused.push(
            refusal.includes("user's own tab") ? `${refusal} ${hint}` : refusal,
          )
          continue
        }
      }
    }
    try {
      const stillOpen = await closeOrStay(
        ctx.session,
        ctx.caller,
        pageId,
        users && !fullAccess ? USER_ANSWERS_LEAVE : LEAVE_DIALOG_HINT,
      )
      if (stillOpen) {
        refused.push(stillOpen)
        continue
      }
    } catch (error) {
      refused.push(
        `Could not close page ${pageId}: ${error instanceof Error ? error.message : String(error)}`,
      )
      continue
    }
    if (info) ownership.forget(info.tabId)
    closed.push(pageId)
  }
  const lines = [
    ...(closed.length > 0
      ? [
          closed.length === 1
            ? `closed page ${closed[0]}`
            : `closed pages ${closed.join(', ')}`,
        ]
      : []),
    ...refused,
  ]
  const data = { closed, ...(ids.length === 1 && { page: ids[0] }) }
  return closed.length === 0
    ? errorResult(lines.join('\n'))
    : textResult(lines.join('\n'), data)
}

/**
 * The caller's own notion of "the current page": the tab its task started on
 * (its browser context), else the tab it used most recently. Undefined when
 * it has neither, in which case the browser's front page is the answer.
 */
async function callerCurrentPage(
  ctx: ToolContext,
): Promise<{ page: PageInfo; source: 'task' | 'recent' } | undefined> {
  const caller = ctx.caller
  if (!caller) return undefined
  const ownership = tabOwnershipOf(ctx.session)
  const pages = (await ctx.session.pages.list()).filter((page) =>
    visibleToCaller(ctx, page),
  )
  const openTabs = new Set(pages.map((page) => page.tabId))
  const candidates: Array<{ tabId: number; source: 'task' | 'recent' }> = []
  if (caller.contextTabId !== undefined) {
    candidates.push({ tabId: caller.contextTabId, source: 'task' })
  }
  // Claims of tabs closed by other tools, such as a background read, must
  // not be taken for the caller's newest page.
  const recent = ownership.lastUsedBy(caller.id, (tabId) => openTabs.has(tabId))
  if (recent !== undefined) candidates.push({ tabId: recent, source: 'recent' })
  if (candidates.length === 0) return undefined
  for (const candidate of candidates) {
    const page = pages.find((p) => p.tabId === candidate.tabId)
    if (page) return { page, source: candidate.source }
  }
  return undefined
}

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
 * `show`: brings a page in front of the user (selects the tab, raises its
 * window). The only agent path that changes the user's view, and only when
 * the agent chooses to show something: its own pages, or the user's own tabs
 * (as when the user asks to be taken to one). Another agent's tab is
 * refused. Showing never claims the tab, so a user tab stays the user's.
 */
async function showPage(
  ctx: ToolContext,
  pageId: number,
  action: 'show' | 'focus',
  reason: string | undefined,
) {
  if (ctx.caller) {
    const info =
      ctx.session.pages.getInfo(pageId) ??
      (await ctx.session.pages.list()).find((p) => p.pageId === pageId)
    if (!info) return errorResult(`tabs ${action}: unknown page ${pageId}.`)
    if (typeof info.tabId === 'number') {
      const decision = tabOwnershipOf(ctx.session).checkShow(
        info.tabId,
        ctx.caller,
        openerTabId(ctx.session, info.targetId),
      )
      // The user's own tabs may be shown; only another agent's is refused.
      if (!decision.ok && decision.reason === 'other-agent') {
        return errorResult(
          `tabs ${action}: page ${pageId} is in use by another agent (${decision.claim.label}); show the user your own pages or their own tabs.`,
        )
      }
    }
  }
  const page = await ctx.session.pages.activate(pageId)
  const why = reason?.trim()
  return textResult(
    `Now showing the user: ${formatPageLine(page)}${why ? ` (reason: ${why})` : ''}`,
    {
      action: 'show',
      page: page.pageId,
      ...(why && { reason: why }),
    },
  )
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
  const emulation = await clearPageEmulation(ctx.session, pageId)
  const monitor = findPageMonitor(ctx.session, info.targetId)
  const routes = monitor ? await clearRoutes(monitor) : 0
  const logpoints = monitor
    ? (await removeLogpoint(monitor, undefined)).length
    : 0
  const capturing = monitor ? networkCaptureFor(monitor).active : false
  if (monitor) await stopNetworkCapture(monitor)
  const trace = await stopRecordingTrace(
    ctx.session,
    pageId,
    TRACE_HANDOFF_FLUSH_WAIT_MS,
  ).catch(() => 'none')
  await endPageWork(ctx.session, pageId)
  await releaseTabLive(ctx.session, pageId)
  const notes = [
    ...(emulation.cleared ? [' Its emulation was reset.'] : []),
    ...(emulation.failed.length > 0
      ? [` Could not reset: ${emulation.failed.join(', ')}.`]
      : []),
    ...(routes > 0 ? [' Its routes were removed.'] : []),
    ...(logpoints > 0 ? [' Its logpoints were removed.'] : []),
    ...(capturing ? [' Its network capture was stopped.'] : []),
    ...(trace === 'stopped' ? [' Its performance recording was stopped.'] : []),
    ...(trace === 'failed'
      ? [' Its performance recording could not be stopped.']
      : []),
  ].join('')
  return textResult(
    mark === 'release'
      ? `Released page ${pageId} to the user; you no longer drive it.${notes}`
      : `Handed page ${pageId} off to the user; it stays open for them and you no longer drive it.${notes}`,
    { page: pageId, owner: mark === 'release' ? 'user' : 'user-handoff' },
  )
}

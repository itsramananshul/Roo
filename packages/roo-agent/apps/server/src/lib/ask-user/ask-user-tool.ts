/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

/**
 * The `ask_user` agent tool: pause the run until the human answers.
 *
 * Registered in SERVER_TOOL_FACTORIES (api/services/mcp/server-tools.ts), so
 * native agents and ACP agents over /mcp both get it. The handler registers
 * the question with the AskUserBroker and awaits the answer; the side panel
 * card, the phone page and the extension's desktop notification all read the
 * broker through /ask-user. Stop aborts the call's signal (the MCP request
 * signal combined with the run's own, see browser-tool-dispatch.ts), which
 * withdraws the question.
 *
 * For `takeover` the tab is brought to the front first, and after the user
 * presses Done the result carries a fresh snapshot so the agent continues
 * from what the page looks like now.
 */

import type { BrowserSession } from '@roo/browser-core/core/session'
import { tabOwnershipOf } from '@roo/browser-core/core/tab-ownership'
import { BROWSER_TOOLS } from '@roo/browser-mcp/registry'
import { busyTabAdvice } from '@roo/browser-mcp/tools/busy-tab'
import {
  probeChallenge,
  showsSignInForm,
} from '@roo/browser-mcp/tools/challenge'
import {
  abandonChallengeHandoff,
  beginChallengeHandoff,
  challengeHandoffOf,
  describeSolverState,
  markChallengeHandoffAnswered,
  moveChallengeHandoff,
  noteAskedOutcome,
  noteUserAsked,
  settleChallengeHandoff,
  wasStepLeft,
} from '@roo/browser-mcp/tools/challenge-handoff'
import {
  defineTool,
  errorResult,
  executeTool,
  type ToolContext,
  type ToolResult,
  textResult,
} from '@roo/browser-mcp/tools/framework'
import { frontPage } from '@roo/browser-mcp/tools/private-tabs'
import {
  isSignInPage,
  type OpenSiteTab,
  otherSignedInTab,
} from '@roo/browser-mcp/tools/signed-in-tab'
import {
  busyTabRefusal,
  otherAgentRefusal,
  pageHeldByOther,
} from '@roo/browser-mcp/tools/tab-guard'
import type { BrowserContext } from '@roo/shared/schemas/browser-context'
import { z } from 'zod/v4'
import type { ServerToolFactory } from '../../api/services/mcp/server-tools'
import {
  ASK_USER_KINDS,
  AskUserAbortedError,
  type AskUserBroker,
  type AskUserKind,
  type AskUserPage,
  type AskUserRequest,
  type AskUserResponse,
  askUserBroker,
  MAX_ASK_CHOICE_CHARS,
  MAX_ASK_CHOICES,
  MAX_ASK_CLOSE_TABS,
  MAX_ASK_QUESTION_CHARS,
} from './ask-user-broker'
import { type PageStep, pageStep } from './page-step'

async function probePageChallenge(ctx: ToolContext, pageId: number) {
  try {
    const { session, url } = await ctx.session.pages.getSession(pageId)
    return await probeChallenge(session, url)
  } catch {
    return null
  }
}

const SIGN_IN_STILL_SHOWS =
  'The sign-in form is still showing on this page, so the user may not be signed in. Look at the page below: go on if you can, otherwise try another way or report it. Do not ask for the same thing again.'

async function signInStillShows(ctx: ToolContext, pageId: number) {
  try {
    const { session } = await ctx.session.pages.getSession(pageId)
    return await showsSignInForm(session)
  } catch {
    return false
  }
}

/** The tool's reply text for each kind of answer. */
export function formatAskUserResponse(response: AskUserResponse): string {
  switch (response.kind) {
    case 'question':
      if ('declined' in response) {
        return 'The user declined to answer. Do not ask the same thing again; continue without it or stop.'
      }
      if (response.choice === undefined) {
        return `The user answered: ${response.answer}`
      }
      return response.answer === response.choice
        ? `The user chose: ${response.choice}`
        : `The user chose: ${response.choice}. Note: ${response.answer}`
    case 'approval':
      return response.approved
        ? `The user approved.${response.note ? ` Note: ${response.note}` : ''}`
        : `The user denied. Do not do it.${response.note ? ` Note: ${response.note}` : ''}`
    case 'takeover':
      if ('closed' in response) {
        return 'The user closed the tab without pressing Done. Go on without it: if the task still needs the site, open it in a new tab and look first, they may be signed in already. Ask for the same step again only if the site still stops you.'
      }
      if ('declined' in response) {
        return `The user could not finish in the tab. Do not ask for the same thing again; try another way or report it.${response.note ? ` Note: ${response.note}` : ''}`
      }
      return `The user finished in the tab and pressed Done.${response.note ? ` Note: ${response.note}` : ''}`
  }
}

/**
 * The page a takeover hands over: the one the agent named, else (in Full
 * access) the sign-in page it used last, else the panel's active tab, else the tab in front (never another chat's private one).
 */
async function resolveTakeoverPage(
  ctx: ToolContext,
  page: number | undefined,
  browserContext: BrowserContext | undefined,
): Promise<number | undefined> {
  if (page !== undefined) return page
  const signIn = await ownSignInPage(ctx).catch(() => undefined)
  if (signIn !== undefined) return signIn
  const active = browserContext?.activeTab
  if (active?.pageId !== undefined) return active.pageId
  if (active?.id !== undefined) {
    const resolved = (await ctx.session.pages.resolveTabIds([active.id])).get(
      active.id,
    )
    if (resolved !== undefined) return resolved
  }
  return (await frontPage(ctx))?.pageId
}

/** The page a Full access agent used last, when that asks to sign in. */
async function ownSignInPage(ctx: ToolContext): Promise<number | undefined> {
  if (!ctx.fullAccess || !ctx.caller) return undefined
  const pages = await ctx.session.pages.list()
  const tabId = tabOwnershipOf(ctx.session).lastUsedBy(ctx.caller.id, (id) =>
    pages.some((page) => page.tabId === id),
  )
  const last = pages.find((page) => page.tabId === tabId)
  return last && (await isSignInPage(ctx, last)) ? last.pageId : undefined
}

/**
 * resolveTakeoverPage, minus tabs another running agent is working in.
 * ask_user is read-only, so the drive guard does not see it, but a takeover
 * raises the tab and can lock it for a challenge solve: another run's tab is
 * never handed to the user from here. A named page is refused; a fallback
 * front tab that is someone else's is dropped (the question goes without one).
 */
async function resolveOwnTakeoverPage(
  ctx: ToolContext,
  page: number | undefined,
  browserContext: BrowserContext | undefined,
): Promise<{ pageId: number | undefined } | { refusal: string }> {
  const pageId = await resolveTakeoverPage(ctx, page, browserContext).catch(
    () => undefined,
  )
  if (pageId === undefined || !pageHeldByOther(ctx.session, ctx.caller, pageId))
    return { pageId }
  return page !== undefined
    ? {
        refusal:
          busyTabRefusal(ctx.session, ctx.caller, page) ??
          otherAgentRefusal(ctx.session, 'ask_user', page),
      }
    : { pageId: undefined }
}

async function describePage(
  session: BrowserSession,
  pageId: number,
): Promise<AskUserPage> {
  const info =
    (await session.pages.refresh(pageId).catch(() => undefined)) ??
    session.pages.getInfo(pageId)
  return askPage({ ...info, pageId })
}

function askPage(info: AskUserPage): AskUserPage {
  return {
    pageId: info.pageId,
    ...(info.tabId !== undefined && { tabId: info.tabId }),
    ...(info.url && { url: info.url }),
    ...(info.title && { title: info.title }),
  }
}

async function snapshotAfterTakeover(
  ctx: ToolContext,
  pageId: number,
): Promise<string> {
  const snapshot = BROWSER_TOOLS.find((tool) => tool.name === 'snapshot')
  if (!snapshot) return ''
  try {
    const result = await executeTool(snapshot, { page: pageId }, ctx)
    const text = result.content
      .map((item) => (item.type === 'text' ? item.text : ''))
      .filter(Boolean)
      .join('\n')
    return text ? `\n\nPage ${pageId} now:\n${text}` : ''
  } catch (error) {
    if (ctx.signal?.aborted) throw error
    return `\n\nCould not snapshot page ${pageId}: ${error instanceof Error ? error.message : String(error)}`
  }
}

/**
 * The tabs an approval with `close_pages` asks to close, as the card shows
 * them. Refuses another agent's tab or an unknown page outright, so the
 * user only ever approves closing their own tabs (or the caller's).
 */
async function resolveCloseTabs(
  ctx: ToolContext,
  kind: string,
  pageIds: number[] | undefined,
): Promise<{ tabs?: AskUserPage[] } | { refusal: string }> {
  if (pageIds === undefined) return {}
  if (kind !== 'approval') {
    return {
      refusal: 'ask_user: close_pages goes with kind "approval" only.',
    }
  }
  const listed = await ctx.session.pages.list()
  const tabs: AskUserPage[] = []
  for (const pageId of [...new Set(pageIds)]) {
    const info = listed.find((p) => p.pageId === pageId)
    if (!info) {
      return {
        refusal: `ask_user: unknown page ${pageId}; take the ids from tabs list.`,
      }
    }
    if (pageHeldByOther(ctx.session, ctx.caller, pageId)) {
      return { refusal: otherAgentRefusal(ctx.session, 'ask_user', pageId) }
    }
    tabs.push(askPage(info))
  }
  return { tabs }
}

interface TabEvents {
  /** The user closed the tab instead of answering. */
  closed(): void
  /** The browser gave the tab a new id. */
  moved(page: AskUserPage): void
}

/** A page in the user's hands, from the takeover question until its answer. */
interface HandedPage {
  /** Follows the tab until the answer. */
  watch(page: AskUserPage, everyMs: number, on: TabEvents): void
  answered(response: AskUserResponse): void
  /** Ends this question's own lock, never a later one. */
  release(): void
}

/**
 * Brings the tab to the front and records that the user is working in it (a
 * login, a check), so the agent cannot act on, navigate or close it meanwhile.
 */
async function handOverPage(
  ctx: ToolContext,
  startPageId: number,
  step: PageStep | undefined,
): Promise<HandedPage> {
  let pageId = startPageId
  // Best effort: a tab that cannot be raised is still the tab the card
  // points at.
  await ctx.session.pages.activate(pageId).catch(() => undefined)
  const startUrl = ctx.session.pages.getInfo(pageId)?.url
  const challenge = await probePageChallenge(ctx, pageId)
  const handoff = beginChallengeHandoff(
    ctx.session,
    pageId,
    challenge ?? { provider: 'takeover' },
    Date.now(),
    ctx.caller?.id,
  )
  const isCurrent = () => challengeHandoffOf(ctx.session, pageId) === handoff
  let stopWatching: (() => void) | undefined
  const release = () => {
    stopWatching?.()
    if (isCurrent()) abandonChallengeHandoff(ctx.session, pageId)
  }
  return {
    watch: (page, everyMs, on) => {
      stopWatching = watchTab(ctx.session, page, everyMs, {
        closed: on.closed,
        moved: (page) => {
          if (isCurrent()) {
            moveChallengeHandoff(ctx.session, pageId, page.pageId)
          }
          pageId = page.pageId
          on.moved(page)
        },
      })
    },
    release,
    answered: (response) => {
      stopWatching?.()
      if (response.kind === 'takeover' && !('closed' in response)) {
        noteUserAsked(
          ctx.session,
          ctx.caller?.id,
          pageId,
          [startUrl, ctx.session.pages.getInfo(pageId)?.url],
          'declined' in response,
          step?.key,
        )
      }
      if (response.kind === 'takeover' && !('done' in response)) release()
      else if (isCurrent()) markChallengeHandoffAnswered(ctx.session, pageId)
    },
  }
}

/** The page a question is about, already in the user's hands for a takeover. */
async function preparePage(
  ctx: ToolContext,
  kind: AskUserKind,
  requested: number | undefined,
  browserContext: BrowserContext | undefined,
  /** An outside client's run has no end after which it could ask again. */
  isInChat: boolean,
  openTakeover: (pageId: number) => AskUserRequest | undefined,
): Promise<
  | { page?: AskUserPage; handed?: HandedPage; open?: AskUserRequest }
  | { refusal: string }
  /** The answer when the user is not asked at all. */
  | { instead: ToolResult }
> {
  if (kind !== 'takeover' && requested === undefined) return {}
  const resolved = await resolveOwnTakeoverPage(ctx, requested, browserContext)
  if ('refusal' in resolved) return resolved
  const { pageId } = resolved
  if (pageId === undefined) return {}
  const open = kind === 'takeover' ? openTakeover(pageId) : undefined
  if (open) return { open }
  if (kind === 'takeover' && ctx.fullAccess) {
    const signedIn = await otherSignedInTab(ctx, pageId).catch(() => undefined)
    if (signedIn) {
      return {
        instead: textResult(useOpenTab(ctx, signedIn), {
          kind: 'takeover',
          fullAccess: true,
          page: signedIn.pageId,
        }),
      }
    }
  }
  const step = kind === 'takeover' ? await pageStep(ctx, pageId) : undefined
  if (step && isInChat) {
    const url = ctx.session.pages.getInfo(pageId)?.url
    if (wasStepLeft(ctx.session, ctx.caller?.id, url, pageId, step.key)) {
      return {
        instead: textResult(stepLeft(pageId), {
          kind: 'takeover',
          page: pageId,
        }),
      }
    }
  }
  const handed =
    kind === 'takeover' ? await handOverPage(ctx, pageId, step) : undefined
  const page = await describePage(ctx.session, pageId).catch(() => ({ pageId }))
  return { page, handed }
}

/** How often a waiting takeover looks whether its tab is still there. */
const TAB_CHECK_MS = 2_000

/**
 * Asks the browser for its tabs instead of listening for a lost connection,
 * because a tab also loses that when a login moves it to another site. Gone
 * twice in a row counts as closed.
 */
function watchTab(
  session: BrowserSession,
  start: AskUserPage,
  everyMs: number,
  on: TabEvents,
): () => void {
  let { tabId } = start
  let shownTabId = tabId
  let missed = 0
  let isChecking = false
  let isStopped = false
  const check = async () => {
    if (isChecking) return
    isChecking = true
    try {
      // Also a page Roo does not list, such as an extension's, is still open.
      const tabs = await session.pages.list({ includeHidden: true })
      if (isStopped) return
      const tab = tabs.find((tab) =>
        tabId === undefined ? tab.pageId === start.pageId : tab.tabId === tabId,
      )
      missed = tab ? 0 : missed + 1
      if (tab && tabId !== shownTabId) {
        shownTabId = tabId
        on.moved(askPage(tab))
      }
      if (missed < 2) return
      stop()
      on.closed()
    } catch {
      // The browser did not answer, which says nothing about the tab.
    } finally {
      isChecking = false
    }
  }
  const unsubscribe = tabOwnershipOf(session).onReplaced((from, to) => {
    if (from !== tabId) return
    tabId = to
    missed = 0
    void check()
  })
  const timer = setInterval(check, everyMs)
  timer.unref?.()
  const stop = () => {
    isStopped = true
    clearInterval(timer)
    unsubscribe()
  }
  return stop
}

/** The answer to an approval in Full access, where nobody is asked. */
export const FULL_ACCESS_APPROVAL =
  'The user was not asked: they chose Full access, which is their yes to everything their task needs. If the task calls for this step, do it now. If it goes beyond what they asked for, leave it out and say so at the end.'

/**
 * The answer to a question in Full access, where the chat never stops for one.
 * A scheduled task may still ask: nobody reads its reply while it runs.
 */
export const FULL_ACCESS_QUESTION =
  'The user was not asked: in Full access nothing stops for a question. Look it up in their open tabs, pages, files or this conversation, else pick the most reasonable option and go on, and say at the end what you chose. If only they can know it and nothing works without it, finish everything else first and ask in your final message. For a login, password, CAPTCHA, code or payment on a page use kind "takeover".'

function useOpenTab(ctx: ToolContext, tab: OpenSiteTab): string {
  const found = `The user was not asked. Page ${tab.pageId}${tab.title ? ` (${JSON.stringify(tab.title.slice(0, 80))})` : ''} is an open tab of the site this sign-in is for and shows no sign-in form, so they are probably signed in there`
  if (tab.isBusy && ctx.caller) {
    return `${found}, but another chat is working in it. ${busyTabAdvice(ctx.session, ctx.caller.id, tab.pageId).text}`
  }
  return `${found}. Full access lets you work in it: take that page and go on there, and do not open a copy of it, because a copy may ask to sign in again. Ask for the sign-in only if that page stops you too.`
}

function stepLeft(pageId: number): string {
  return `The user was not asked again: they already had this step in this run, and page ${pageId} still shows it. Do not ask for it again. Reach the goal another way (another page or source), or finish everything else and say at the end what is missing.`
}

export interface AskUserToolOptions {
  broker?: AskUserBroker
  /** Injectable for tests; defaults to the browser `snapshot` tool. */
  snapshotPage?: (ctx: ToolContext, pageId: number) => Promise<string>
  /** Injectable for tests; how often the tab of a takeover is looked for. */
  tabCheckMs?: number
}

export function createAskUserToolFactory(
  options: AskUserToolOptions = {},
): ServerToolFactory {
  const broker = options.broker ?? askUserBroker
  const snapshotPage = options.snapshotPage ?? snapshotAfterTakeover
  return (scope) => {
    const collect = (request: AskUserRequest, ctx: ToolContext) =>
      awaitAnswer(broker, request, ctx, scope.toolCallBudgetMs, snapshotPage)
    return defineTool({
      name: 'ask_user',
      description:
        'Pause and ask the user, then continue with their answer. kind "question" asks for information (offer `choices` when there are a few likely answers); "approval" asks before a risky or irreversible step (paying, sending, deleting); when the user asked you to close their own tabs, ask one "approval" with `close_pages` listing every page to close (the card lists them), and once approved close them with tabs action="close"; "takeover" hands the user a tab to do something themselves and waits for Done. Use takeover when a page shows a captcha, human verification or login wall. The user may answer from the side panel or their phone; the run waits as long as it takes.',
      fullAccessDescription:
        'Hand the user a tab for what only they can do there: kind "takeover" for a login, password, CAPTCHA, 2FA code or payment details, then it waits for Done and you go on in that tab. Before you ask for a login, look in their open tabs: they may be signed in to the site already, and you may work in those tabs. The user chose Full access, so nothing else stops for them: an "approval" is never asked, and a "question" only in a scheduled task that cannot go on without the answer. The user may answer from the side panel or their phone; the run waits as long as it takes.',
      input: z.object({
        question: z
          .string()
          .min(1)
          .max(MAX_ASK_QUESTION_CHARS)
          .describe('What to ask, in one or two plain sentences.'),
        choices: z
          .array(z.string().max(MAX_ASK_CHOICE_CHARS))
          .max(MAX_ASK_CHOICES)
          .optional()
          .describe(
            'For kind "question": short options shown as buttons. The user may still type something else.',
          ),
        kind: z
          .enum(ASK_USER_KINDS)
          .default('question')
          .describe('question, approval or takeover.'),
        page: z
          .number()
          .int()
          .optional()
          .describe(
            'For takeover: the page id to hand over. Defaults to the active tab.',
          ),
        close_pages: z
          .array(z.number().int())
          .min(1)
          .max(MAX_ASK_CLOSE_TABS)
          .optional()
          .describe(
            'For kind "approval": page ids of the user\'s own tabs to close, when the user asked you to close them. Approving lets you close exactly these with tabs action="close".',
          ),
      }),
      // Read-only: asking changes no page, file or record (takeover only
      // brings a tab to the front), and a read-only agent that meets a
      // captcha needs this most.
      annotations: { title: 'Ask the user', readOnlyHint: true },
      handler: async (args, ctx) => {
        if (ctx.fullAccess && args.kind === 'approval') {
          return textResult(FULL_ACCESS_APPROVAL, {
            kind: 'approval',
            fullAccess: true,
          })
        }
        const inFullAccessChat = ctx.fullAccess && ctx.attended !== false
        if (inFullAccessChat && args.kind === 'question') {
          return textResult(FULL_ACCESS_QUESTION, {
            kind: 'question',
            fullAccess: true,
          })
        }
        // Checked first, so a refusal leaves nothing set up to undo.
        const close = await resolveCloseTabs(ctx, args.kind, args.close_pages)
        if ('refusal' in close) return errorResult(close.refusal)
        const closeTabs = close.tabs
        const target = await preparePage(
          ctx,
          args.kind,
          args.page,
          scope.getBrowserContext(),
          scope.conversationId !== undefined,
          (pageId) => broker.openTakeover(scope.conversationId, pageId),
        )
        if ('refusal' in target) return errorResult(target.refusal)
        if ('instead' in target) return target.instead
        // The page is the user's already: wait with them, no second card.
        if (target.open) return await collect(target.open, ctx)
        const { page, handed } = target

        if (ctx.signal?.aborted) {
          handed?.release()
          throw new AskUserAbortedError()
        }
        // The run can end while no call waits on the question (a client
        // with a call budget is between ask_user_wait calls), so the lock is
        // released by the broker when the question is withdrawn. An answer
        // ends it too, even before the next wait collects it.
        const request = broker.register(
          {
            conversationId: scope.conversationId,
            kind: args.kind,
            question: args.question,
            choices: args.choices,
            page,
            closeTabs,
          },
          Date.now(),
          {
            onWithdrawn: () => handed?.release(),
            onAnswered: (response) => handed?.answered(response),
          },
        )
        if (page) {
          handed?.watch(page, options.tabCheckMs ?? TAB_CHECK_MS, {
            closed: () => broker.tabClosed(request.id),
            moved: (page) => broker.movePage(request.id, page),
          })
        }
        return await collect(request, ctx)
      },
    })
  }
}

/**
 * `ask_user_wait`: picks up a question that `ask_user` handed back unanswered
 * because the client abandons calls after a fixed time (see
 * lib/mcp-call-budget.ts). Clients without such a limit never see the
 * hand-back, so they never need this tool.
 */
export function createAskUserWaitToolFactory(
  options: AskUserToolOptions = {},
): ServerToolFactory {
  const broker = options.broker ?? askUserBroker
  const snapshotPage = options.snapshotPage ?? snapshotAfterTakeover
  return (scope) =>
    defineTool({
      name: 'ask_user_wait',
      description:
        'Keep waiting for the answer to a question you already asked with ask_user. Call it only when Roo said the user has not answered yet, passing the id it gave. It returns the answer, or says to call it again; never ask the same question again instead.',
      input: z.object({
        id: z
          .string()
          .min(1)
          .max(MAX_ASK_REQUEST_ID_CHARS)
          .describe('The question id from the "still waiting" result.'),
        outcome: z
          .enum(['done', 'declined'])
          .optional()
          .describe(
            'Only when the user wrote a message while a page was theirs: "done" if it says they finished there, "declined" if they will not do it.',
          ),
      }),
      annotations: { title: 'Wait for the user', readOnlyHint: true },
      handler: async (args, ctx) => {
        const request = broker.get(args.id)
        if (!request || request.conversationId !== scope.conversationId) {
          return errorResult(
            `No open question has id ${args.id}. It was answered and collected, or withdrawn. Do not wait on it again; ask again with ask_user only if you still need the answer.`,
          )
        }
        if (args.outcome && !broker.answerFromMessage(args.id, args.outcome)) {
          return errorResult(
            'The user has written nothing that answers this. Call ask_user_wait with the id alone to keep waiting.',
          )
        }
        return await awaitAnswer(
          broker,
          request,
          ctx,
          scope.toolCallBudgetMs,
          snapshotPage,
        )
      },
    })
}

const MAX_ASK_REQUEST_ID_CHARS = 100

/** Goes with a message the user wrote while they had a page of the agent. */
export function heldTakeoverNote(
  broker: AskUserBroker,
  conversationId: string,
): string | undefined {
  const [held] = broker.heldTakeovers(conversationId)
  if (!held) return undefined
  return `The user wrote this message while page ${held.page?.pageId ?? ''} is theirs for the step you asked for. That card is still open, so do not ask again. If the message says they finished, call ask_user_wait with id "${held.id}" and outcome "done"; the tab is then yours again. If they will not do it or want something else instead, use outcome "declined". Otherwise answer in a few words and call ask_user_wait with the id alone to keep waiting; do not end your turn.`
}

/** The tool's reply while the user has not answered within the call budget. */
export function formatStillWaiting(request: AskUserRequest): string {
  return `The user has not answered yet; the question is still open on their screen. Call ask_user_wait with id "${request.id}" now to keep waiting. Do not ask again and do not continue without the answer.`
}

async function awaitAnswer(
  broker: AskUserBroker,
  request: AskUserRequest,
  ctx: ToolContext,
  budgetMs: number | undefined,
  snapshotPage: (ctx: ToolContext, pageId: number) => Promise<string>,
) {
  let result: Awaited<ReturnType<AskUserBroker['wait']>>
  try {
    result = await broker.wait(request.id, {
      signal: ctx.signal,
      budgetMs,
    })
  } catch (error) {
    // Stopped or withdrawn: the broker's onWithdrawn releases the lock this
    // question made, and another question's lock stays.
    throw error
  }
  if (result.status === 'waiting') {
    return textResult(formatStillWaiting(request), {
      requestId: request.id,
      status: 'waiting',
    })
  }
  const { response } = result
  const pageId = request.page?.pageId
  let text = formatAskUserResponse(response)
  if (
    response.kind === 'approval' &&
    response.approved &&
    request.closeTabs?.length &&
    ctx.caller
  ) {
    tabOwnershipOf(ctx.session).grantClose(
      request.closeTabs.flatMap((tab) =>
        tab.tabId === undefined
          ? []
          : [
              {
                tabId: tab.tabId,
                ...(tab.url !== undefined && { url: tab.url }),
              },
            ],
      ),
      ctx.caller.id,
    )
    text += `\nClose them now with tabs action="close" pages=[${request.closeTabs.map((tab) => tab.pageId).join(', ')}].`
  }
  if (
    response.kind === 'takeover' &&
    'done' in response &&
    pageId !== undefined
  ) {
    // Done gives the tab back. Without this the agent had to open the site in
    // a new tab, where the user could have to sign in all over again.
    const tabId =
      ctx.session.pages.getInfo(pageId)?.tabId ?? request.page?.tabId
    if (
      ctx.caller &&
      typeof tabId === 'number' &&
      tabOwnershipOf(ctx.session).handOver(tabId, ctx.caller)
    ) {
      text += `\nPage ${pageId} is yours again: go on in this same tab. Do not open the site in another tab and do not ask the user to sign in again.`
    }
    const challenge = await probePageChallenge(ctx, pageId)
    const step = await pageStep(ctx, pageId)
    // A login may have ended on another site than it began on.
    noteAskedOutcome(
      ctx.session,
      ctx.caller?.id,
      pageId,
      ctx.session.pages.getInfo(pageId)?.url,
      challenge !== null,
      step?.isKnown ? step.key : undefined,
    )
    if (challengeHandoffOf(ctx.session, pageId)) {
      const settled = settleChallengeHandoff(ctx.session, pageId, challenge)
      const solver = describeSolverState(settled)
      if (solver) text += `\n${solver}`
      if (!challenge && (await signInStillShows(ctx, pageId))) {
        text += `\n${SIGN_IN_STILL_SHOWS}`
      }
    }
    text += await snapshotPage(ctx, pageId)
  }
  return textResult(text, {
    requestId: request.id,
    ...response,
    ...(pageId !== undefined && { page: pageId }),
  })
}

import type { LoadState } from '@roo/browser-core/core/navigation'
import type { PageUiTracker } from '@roo/browser-core/core/page-ui'
import type {
  AuthChallenge,
  AuthRequiredEvent,
  RequestPausedEvent,
} from '@roo/cdp-protocol/domains/fetch'
import type { ProtocolApi } from '@roo/cdp-protocol/protocol-api'
import { TIMEOUTS } from '@roo/shared/constants/timeouts'
import { z } from 'zod/v4'
import { defineTool, errorResult, textResult } from './framework'
import { pageUiOf } from './page-ui-notes'

/**
 * `http_auth`: HTTP Basic/Digest/NTLM sign-in prompts, which are browser UI
 * rather than page content.
 *
 * For the duration of one call it arms Fetch on the page's session with
 * handleAuthRequests, loads the URL, and answers Fetch.authRequired: with the
 * credentials passed in this call when the challenge comes from the origin
 * they were given for, otherwise by cancelling and reporting the challenge
 * so the agent can ask the user. Fetch pauses every request while armed, so
 * each Fetch.requestPaused is continued immediately, and Fetch is disabled in
 * `finally` so normal browsing is never intercepted afterwards. The browser's
 * password manager is never consulted.
 */

export interface ChallengeInfo {
  origin: string
  realm: string
  scheme: string
  source: 'Server' | 'Proxy'
}

export type AuthDecision =
  | { response: 'ProvideCredentials'; username: string; password: string }
  | {
      response: 'CancelAuth'
      reason: 'no-credentials' | 'other-origin' | 'proxy' | 'rejected'
    }

/**
 * Pure policy for one challenge. Credentials go only to the server origin the
 * user named, at most once per request, origin and realm (a second challenge
 * means they were rejected), and never to a proxy.
 */
export function decideAuth(
  challenge: AuthChallenge,
  credentials: { origin: string; username: string; password: string } | null,
  attemptsForOrigin: number,
): AuthDecision {
  if (challenge.source === 'Proxy') {
    return { response: 'CancelAuth', reason: 'proxy' }
  }
  if (!credentials) return { response: 'CancelAuth', reason: 'no-credentials' }
  if (originOf(challenge.origin) !== credentials.origin) {
    return { response: 'CancelAuth', reason: 'other-origin' }
  }
  if (attemptsForOrigin > 0)
    return { response: 'CancelAuth', reason: 'rejected' }
  return {
    response: 'ProvideCredentials',
    username: credentials.username,
    password: credentials.password,
  }
}

export function originOf(value: string): string | null {
  try {
    const url = new URL(value)
    return url.origin === 'null' ? null : url.origin
  } catch {
    return null
  }
}

export const http_auth = defineTool({
  name: 'http_auth',
  description:
    'Handle a browser sign-in prompt (HTTP Basic/Digest auth: "Sign in to access this site"), which page tools cannot see. Loads url (or reloads the page) while watching for the challenge. Without username/password it reports the challenge (origin, realm, scheme) so you can ask the user for credentials; with them it signs in to that origin only. Use only credentials the user gave you for this site in this conversation; never guess or reuse others. Proxy sign-ins are reported, never answered.',
  input: z
    .object({
      page: z.number().int().describe('Page id from `tabs`.'),
      url: z
        .string()
        .max(8_000)
        .optional()
        .describe('URL to load; defaults to reloading the page.'),
      username: z.string().max(1_000).optional(),
      password: z.string().max(1_000).optional(),
    })
    .strict(),
  annotations: {
    title: 'HTTP sign-in',
    readOnlyHint: false,
    destructiveHint: true,
    openWorldHint: true,
  },
  handler: async (args, ctx) => {
    if ((args.username === undefined) !== (args.password === undefined)) {
      return errorResult(
        'http_auth: pass both username and password, or neither.',
      )
    }
    const tracker = pageUiOf(ctx.session)
    if (!tracker) {
      return errorResult('http_auth: browser UI tracking is unavailable.')
    }
    const { session } = await ctx.session.pages.getSession(args.page)
    const targetUrl =
      args.url ??
      (await ctx.session.pages.refresh(args.page).catch(() => undefined))
        ?.url ??
      ctx.session.pages.getInfo(args.page)?.url ??
      ''
    const origin = originOf(targetUrl)
    if (!origin || !/^https?:/.test(targetUrl)) {
      return errorResult('http_auth: url must be an http(s) URL.')
    }
    const credentials =
      args.username !== undefined && args.password !== undefined
        ? { origin, username: args.username, password: args.password }
        : null

    const outcome = await withAuthArmed(
      tracker,
      args.page,
      session,
      credentials,
      // Like navigate: control returns at the usual point while a slow page
      // keeps loading; the load is never stopped.
      () => {
        const wait = {
          signal: ctx.signal,
          returnAfterMs: TIMEOUTS.PAGE_LOAD_WAIT,
        }
        const nav = ctx.session.nav(args.page)
        return args.url ? nav.goto(args.url, wait) : nav.reload(wait)
      },
    )

    const challenge = outcome.acceptedChallenge ?? outcome.challenges.at(-1)
    const structured = {
      page: args.page,
      url: targetUrl,
      signedIn: outcome.provided && !outcome.rejected,
      ...(challenge && { challenge }),
    }
    if (!challenge) {
      if (outcome.load?.failed) {
        return textResult(
          `The page could not be loaded (${outcome.load.failed}), so no HTTP sign-in was requested.`,
          { ...structured, failed: outcome.load.failed },
        )
      }
      return textResult(
        `No HTTP sign-in was requested while loading ${targetUrl}.`,
        structured,
      )
    }
    const where = `${challenge.scheme} sign-in for ${challenge.origin}${challenge.realm ? ` (realm ${JSON.stringify(challenge.realm)})` : ''}`
    if (outcome.rejected) {
      return textResult(
        `The site rejected those credentials (${where}). Ask the user to check them.`,
        structured,
      )
    }
    if (outcome.provided) {
      return textResult(`Signed in: answered ${where}.`, structured)
    }
    const why =
      challenge.source === 'Proxy'
        ? 'This is a proxy sign-in; ask the user to enter it in the browser.'
        : credentials
          ? `The challenge came from ${challenge.origin}, not ${origin}, so the credentials were not sent.`
          : 'Ask the user for the username and password, then call http_auth again with them.'
    return textResult(`The page asks for ${where}. ${why}`, structured)
  },
})

interface ArmedOutcome {
  challenges: ChallengeInfo[]
  provided: boolean
  rejected: boolean
  acceptedChallenge?: ChallengeInfo
  load?: LoadState
}

/** Arms Fetch auth handling on one page for the duration of `run`. */
async function withAuthArmed(
  tracker: PageUiTracker,
  pageId: number,
  session: ProtocolApi,
  credentials: { origin: string; username: string; password: string } | null,
  run: () => Promise<LoadState | undefined>,
): Promise<ArmedOutcome> {
  const outcome: ArmedOutcome = {
    challenges: [],
    provided: false,
    rejected: false,
  }
  const attempts = new Map<string, number>()
  const provided = new Map<string, ChallengeInfo>()
  const rejected = new Set<string>()
  const unsubscribers: Array<() => void> = []
  const subscribe = (method: string, handler: (params: unknown) => void) => {
    const off = tracker.onPageEvent(pageId, method, handler)
    if (!off) throw new Error('http_auth: the page session is not attached.')
    unsubscribers.push(off)
  }

  // While armed every request pauses here; continue it right away. A failed
  // continue means the request is already gone (navigation, tab closed).
  subscribe('Fetch.requestPaused', (raw) => {
    const event = raw as RequestPausedEvent
    session.Fetch.continueRequest({ requestId: event.requestId }).catch(
      () => {},
    )
  })
  subscribe('Fetch.authRequired', (raw) => {
    const event = raw as AuthRequiredEvent
    const challenge = event.authChallenge
    const origin = originOf(challenge.origin) ?? challenge.origin
    // A page can challenge several requests at once and use several realms on
    // the same origin: each request and realm has its own one try.
    const key = [
      event.requestId,
      origin,
      challenge.scheme,
      challenge.realm,
    ].join('\u0000')
    const decision = decideAuth(challenge, credentials, attempts.get(key) ?? 0)
    attempts.set(key, (attempts.get(key) ?? 0) + 1)
    const info: ChallengeInfo = {
      origin: challenge.origin,
      realm: challenge.realm,
      scheme: challenge.scheme,
      source: challenge.source ?? 'Server',
    }
    outcome.challenges.push(info)
    if (decision.response === 'ProvideCredentials') {
      provided.set(key, info)
    } else if (decision.reason === 'rejected') {
      rejected.add(key)
    }
    session.Fetch.continueWithAuth({
      requestId: event.requestId,
      authChallengeResponse:
        decision.response === 'ProvideCredentials'
          ? decision
          : { response: 'CancelAuth' },
    }).catch(() => {})
  })

  try {
    await session.Fetch.enable({
      handleAuthRequests: true,
      patterns: [{ urlPattern: '*' }],
    })
    outcome.load = await run()
  } finally {
    // Disabling releases anything still paused and stops interception.
    await session.Fetch.disable().catch(() => {})
    for (const off of unsubscribers) off()
  }
  const accepted = [...provided].find(([key]) => !rejected.has(key))?.[1]
  outcome.provided = provided.size > 0
  outcome.rejected = provided.size > 0 && accepted === undefined
  if (accepted) outcome.acceptedChallenge = accepted
  return outcome
}

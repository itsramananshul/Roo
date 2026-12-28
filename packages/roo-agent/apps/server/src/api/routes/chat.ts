import { zValidator } from '@hono/zod-validator'
import type { Browser } from '@roo/browser-core/browser'
import type { ConversationPanelAssignments } from '@roo/shared/schemas/conversation-panels'
import { createUIMessageStreamResponse } from 'ai'
import { Hono } from 'hono'
import { z } from 'zod'
import { clearGoal, hydrateGoal, setGoal } from '../../agent/goals'
import { SessionStore } from '../../agent/session-store'
import type { AcpAgentRuntime } from '../../lib/agents/acp/acp-agent-runtime'
import { agentErrorLog } from '../../lib/agents/acp/start-failure'
import { askUserBroker } from '../../lib/ask-user/ask-user-broker'
import { endUnansweredRuns } from '../../lib/ask-user/unanswered-runs'
import { SERVER_CREDENTIALED_PROVIDERS } from '../../lib/clients/llm/config'
import { logger } from '../../lib/logger'
import { dbProviderStore } from '../../lib/providers/provider-store'
import type { RunClaims } from '../../lib/schedules/run-claims'
import {
  type ChatProviderLookup,
  hydrateChatProvider,
  scheduledAgentRequest,
} from '../services/chat-provider-config'
import {
  ChatService,
  type ChatServiceDeps,
  type RunRequestHydrator,
  UNREADABLE_MODE,
} from '../services/chat-service'
import {
  ConversationRunNotFoundError,
  ConversationRuns,
  type SteerMutationResult,
} from '../services/conversation-runs'
import type { KlavisService } from '../services/klavis'
import type { BrowserMcpModule } from '../services/mcp/browser-mcp-module'
import { RUN_RECOVERY_LIMITS } from '../services/run-recovery'
import type { ServerActivity } from '../services/server-activity'
import {
  AccessModeRequestSchema,
  type AcpChatRequest,
  type ChatRequest,
  ChatRequestSchema,
  type Env,
  GoalRequestSchema,
  type HydratedChatRequest,
  type RooChatRequest,
  SteerRequestSchema,
  WarmChatRequestSchema,
} from '../types'
import { isTrustedAppRequest } from '../utils/request-auth'
import { resolveBrowserContextPageIds } from '../utils/resolve-browser-context-page-ids'
import { ConversationIdParamSchema } from '../utils/validation'

const WorkerQuerySchema = z.object({
  profileId: z.string().min(1),
  workerId: z.string().min(1),
  ownSetup: z.string().optional(),
})

interface ChatRouteDeps {
  browser: Browser
  browserMcp: BrowserMcpModule
  rooId?: string
  klavis?: KlavisService
  aiSdkDevtoolsEnabled?: boolean
  serverPort: number
  resourcesDir?: string | null
  activity?: ServerActivity
  acpRuntime?: AcpAgentRuntime
  conversationRuns?: ConversationRuns
  /** Told which browser profiles are open; see lib/schedules/run-claims.ts. */
  scheduledRunClaims?: Pick<RunClaims, 'connect'>
  tellScheduledRun?: ChatServiceDeps['tellScheduledRun']
  /** Injectable so the hydration path is testable without a database. */
  providerStore?: ChatProviderLookup
  /**
   * Receives work to run once the server is listening. The chat routes use it
   * to resume runs a restart interrupted (services/run-recovery.ts).
   */
  registerStartupTask?: (task: () => Promise<void>) => void
  /**
   * Receives the cleanup for a conversation deleted elsewhere (History). Like
   * DELETE /chat/:conversationId it stops a live run, drops the run record and
   * releases the session. It also removes the files CLI agents'
   * sessions are saved in. That route leaves them: the panel calls it when a
   * new chat is started, and the chat it leaves stays in History.
   */
  registerConversationCleanup?: (
    cleanup: (conversationId: string) => Promise<void>,
  ) => void
  /** Receives what ends the chat of a scheduled run that is stopped. */
  registerRunEnd?: (end: (conversationId: string) => Promise<boolean>) => void
  /** Receives what ends the runs of an agent that was deleted. */
  registerAgentStop?: (stop: (agentId: string) => Promise<void>) => void
}

/**
 * The one place a route reads provider credentials.
 *
 * The store's ordinary reads return a projection without them, so building an
 * outbound model request has to ask for them by name. Anything else that
 * reaches for this lookup is doing something it should not.
 */
const credentialedProviderLookup: ChatProviderLookup = {
  get: (id) => dbProviderStore.getWithCredentials(id),
  getDefault: () => dbProviderStore.getSelectedWithCredentials(),
}

// /chat deliberately exposes a plain Hono type. Its AI SDK stream payloads are
// not an RPC contract, and carrying every inferred route through the root app
// exceeds TypeScript's instantiation depth.
export function createChatRoutes(deps: ChatRouteDeps): Hono<Env> {
  const { rooId } = deps

  const sessionStore = new SessionStore()
  // The steer-queue routes read the same run manager the service drives, so a
  // standalone router (tests) still shares one instance between them.
  const conversationRuns =
    deps.conversationRuns ?? new ConversationRuns({ activity: deps.activity })
  const service = new ChatService({
    sessionStore,
    klavis: deps.klavis,
    browser: deps.browser,
    browserMcp: deps.browserMcp,
    rooId,
    aiSdkDevtoolsEnabled: deps.aiSdkDevtoolsEnabled,
    serverPort: deps.serverPort,
    resourcesDir: deps.resourcesDir,
    activity: deps.activity,
    acpRuntime: deps.acpRuntime,
    conversationRuns,
    tellScheduledRun: deps.tellScheduledRun,
  })

  deps.registerStartupTask?.(async () => {
    await service.resumeInterruptedRuns(
      storedRunHydrator(deps.providerStore ?? credentialedProviderLookup),
    )
  })

  deps.registerConversationCleanup?.(async (conversationId) => {
    try {
      await service.deleteConversation(conversationId)
    } finally {
      await deps.acpRuntime?.deleteConversation(conversationId)
    }
  })

  endUnansweredRuns({
    broker: askUserBroker,
    activeRun: (conversationId) => conversationRuns.activeRun(conversationId),
    stop: (conversationId, error) => service.endRun(conversationId, error),
  })
  deps.registerRunEnd?.((conversationId) => service.endRun(conversationId))
  deps.registerAgentStop?.((agentId) => service.stopAgentRuns(agentId))

  const app = new Hono<Env>()
  app.post('/', zValidator('json', ChatRequestSchema), async (c) => {
    const input = c.req.valid('json')
    const providerStore = deps.providerStore ?? credentialedProviderLookup
    const parsed =
      (isRooChatRequest(input) &&
        (await scheduledAgentRequest(input, providerStore))) ||
      input
    const parsedBrowserRequest = isRooChatRequest(parsed) ? parsed : null
    if (!parsedBrowserRequest && !isTrustedAppRequest(c)) {
      return c.json({ error: 'Forbidden' }, 403)
    }

    // The provider configuration is filled from the stored row here rather than
    // shipped on every message. A client from before this change sends it all
    // inline and simply finds nothing to overlay.
    let request: HydratedChatRequest
    if (parsedBrowserRequest) {
      const hydrated = await hydrateChatProvider(
        parsedBrowserRequest,
        providerStore,
      )
      if (!hydrated.ok) return c.json({ error: hydrated.error }, 400)
      // A roo request is otherwise allowed without the app-origin check,
      // on the reasoning that it carries its own credentials and so can only
      // spend what the caller already held.
      //
      // Two things break that reasoning, and both have to be caught. Naming a
      // stored provider has the server supply the key. So does naming one of
      // the provider types the server credentials itself: the oauth three take
      // a token from this machine's store and roo takes the gateway
      // credential, none of which the request carries. A caller that genuinely
      // brought its own key is as unrestricted as it was before.
      const usesServerCredentials =
        hydrated.usedStoredProvider ||
        SERVER_CREDENTIALED_PROVIDERS.has(hydrated.request.provider)
      if (usesServerCredentials && !isTrustedAppRequest(c)) {
        return c.json({ error: 'Forbidden' }, 403)
      }
      request = hydrated.request
    } else {
      request = parsed as AcpChatRequest
    }
    const browserRequest = isRooChatRequest(request) ? request : null

    const provider = browserRequest?.provider ?? request.target.type
    const model = browserRequest?.model

    logger.info('Chat request received', {
      conversationId: request.conversationId,
      provider,
      model,
    })

    return service.processMessage(request, c.req.raw.signal)
  })
  app.get('/panels', (c) => {
    if (!isTrustedAppRequest(c)) {
      return c.json({ error: 'Forbidden' }, 403)
    }
    // Every open browser profile's background worker keeps this one stream, so
    // it doubles as the sign that the worker is alive.
    const worker = WorkerQuerySchema.safeParse(c.req.query())
    const disconnect = worker.success
      ? deps.scheduledRunClaims?.connect({
          ...worker.data,
          ownSetup: worker.data.ownSetup === 'true',
        })
      : undefined
    if (disconnect) {
      if (c.req.raw.signal.aborted) disconnect()
      c.req.raw.signal.addEventListener('abort', disconnect, { once: true })
    }
    return panelAssignmentsResponse(service.subscribePanelAssignments())
  })
  app.get('/runs', (c) => {
    // Read-only projection for the conversation list: a turn may belong to a
    // panel that is closed, so the list polls this instead of every `/state`.
    c.header('Cache-Control', 'no-store')
    return c.json({
      conversationIds: service.runningConversationIds(),
      agentIds: service.runningAgentIds(),
    })
  })
  app.delete('/panels/:tabId', async (c) => {
    if (!isTrustedAppRequest(c)) return c.json({ error: 'Forbidden' }, 403)
    const tabId = Number(c.req.param('tabId'))
    if (!Number.isInteger(tabId) || tabId < 0)
      return c.json({ error: 'Invalid tab id' }, 400)
    // `scope=panel`: the panel moved to another conversation, but the tab is
    // still open and a run may still be working in it. Otherwise the tab closed.
    if (c.req.query('scope') === 'panel') service.releasePanelTab(tabId)
    else {
      const chats = ClosedTabChatsSchema.safeParse(
        await c.req.json().catch(() => undefined),
      )
      // Not awaited: an agent that is still at work takes a moment to end.
      void service.removePanelTab(tabId, chats.data)
    }
    return c.json({ success: true })
  })
  app.post(
    '/panels/replace',
    zValidator('json', ReplacePanelTabSchema),
    (c) => {
      if (!isTrustedAppRequest(c)) return c.json({ error: 'Forbidden' }, 403)
      const { fromTabId, toTabId } = c.req.valid('json')
      service.replacePanelTab(fromTabId, toTabId)
      return c.json({ success: true })
    },
  )
  // Best-effort pre-warm: the panel calls this when a fresh conversation is
  // ready so the ACP process starts while the user is still typing. A failure
  // is reported but never fails the panel, which will cold start on send.
  app.post(
    '/:conversationId/warm',
    zValidator('json', WarmChatRequestSchema),
    async (c) => {
      const parsed = ConversationIdParamSchema.safeParse({
        conversationId: c.req.param('conversationId'),
      })
      if (!parsed.success) {
        return c.json({ error: 'Invalid conversation id' }, 400)
      }
      if (!isTrustedAppRequest(c)) return c.json({ error: 'Forbidden' }, 403)

      try {
        await service.warmAcp({
          ...c.req.valid('json'),
          conversationId: parsed.data.conversationId,
        })
        return c.json({ warmed: true })
      } catch (error) {
        logger.debug('ACP warm failed', {
          conversationId: parsed.data.conversationId,
          ...agentErrorLog(error),
        })
        return c.json({ warmed: false })
      }
    },
  )
  app.get('/:conversationId/state', async (c) => {
    // Keep this handler's type shallow: combining an awaited response with the
    // Zod middleware overload exceeds TypeScript's depth in the composed API.
    const parsed = ConversationIdParamSchema.safeParse(c.req.param())
    if (!parsed.success)
      return c.json({ error: 'Invalid conversation id' }, 400)
    const snapshot = await service.getRunSnapshot(parsed.data.conversationId)
    c.header('Cache-Control', 'no-store')
    if (!snapshot) {
      // A run interrupted by the restart resumes shortly: not gone, just not
      // back yet. A panel keeps the conversation and follows the run once it
      // is routed again.
      if (await service.isAwaitingResume(parsed.data.conversationId)) {
        c.header(
          'Retry-After',
          String(Math.ceil(RUN_RECOVERY_LIMITS.START_DELAY_MS / 1000)),
        )
        return c.json({ error: 'Conversation run is resuming' }, 503)
      }
      // A run may have started between the read above and this check.
      const started = await service.getRunSnapshot(parsed.data.conversationId)
      if (started) return c.json(started)
      return c.json({ error: 'Conversation not found' }, 404)
    }
    return c.json(snapshot)
  })
  app.get(
    '/:conversationId/stream',
    zValidator('param', ConversationIdParamSchema),
    (c) => {
      const { conversationId } = c.req.valid('param')
      // The run may finish after a panel hydrates `state` but before this GET.
      // Completed records still replay their buffered chunks, closing that race
      // without making the panel reconstruct an assistant message itself.
      try {
        const from = Number(c.req.query('from') ?? 0)
        const stream = service.subscribe(
          conversationId,
          c.req.query('runId'),
          Number.isInteger(from) && from > 0 ? from : 0,
        )
        return stream
          ? createUIMessageStreamResponse({ stream })
          : new Response(null, { status: 204 })
      } catch (error) {
        if (!(error instanceof ConversationRunNotFoundError)) throw error
        // A newer turn won the state/stream race. The panel must hydrate again;
        // replaying that new stream onto an older snapshot would mix turns.
        return c.json({ error: 'Conversation run changed' }, 409)
      }
    },
  )
  app.post(
    '/:conversationId/stop',
    zValidator('param', ConversationIdParamSchema),
    async (c) => {
      // Same gate as steer and goal: stopping someone's run is a write, so a
      // web page cannot trigger it through the loopback port. The remote
      // gateway forwards with the extension origin and still passes.
      if (!isTrustedAppRequest(c)) return c.json({ error: 'Forbidden' }, 403)
      const { conversationId } = c.req.valid('param')
      return c.json({ stopped: await service.stop(conversationId) })
    },
  )
  /**
   * Adds a message to the run that is already live. This is the path the
   * composer uses when the user sends while the agent is working: the run is
   * never stopped, and the instruction is delivered to the model or the CLI.
   *
   * With `now: true` ("steer now") the current turn is also cut short so the
   * message becomes the run's next turn right away. `interrupted` says whether
   * a turn was actually cut short; when none could be (it is still being
   * prepared, or just ended), the message stays queued as an ordinary steer.
   * The same happens without `now` while the agent waits for an answer.
   */
  app.post(
    '/:conversationId/steer',
    zValidator('param', ConversationIdParamSchema),
    zValidator('json', SteerWithIdSchema),
    async (c) => {
      const { conversationId } = c.req.valid('param')
      if (!isTrustedAppRequest(c)) return c.json({ error: 'Forbidden' }, 403)
      const { message, id, now, browserContext } = c.req.valid('json')
      const steer = conversationRuns.enqueueSteer(
        conversationId,
        message,
        id,
        // Without its page id the agent still learns the tab's address.
        await resolveBrowserContextPageIds(deps.browser, browserContext).catch(
          () => browserContext,
        ),
      )
      // An agent waiting for an answer reads no messages, so one written now
      // would lie there until the card is answered as well. It takes the
      // place of the question instead.
      const interrupted =
        steer !== undefined &&
        (now === true || conversationRuns.isAwaitingWords(conversationId)) &&
        conversationRuns.interruptTurn(conversationId) === 'interrupted'
      return c.json(
        {
          accepted: steer !== undefined,
          conversationId,
          steer: steer ?? null,
          interrupted,
        },
        steer ? 202 : 409,
      )
    },
  )
  /**
   * "Steer now" for a message already queued (a chip above the composer):
   * cuts the current turn short so the queue becomes the next turn. 404 for
   * an id the run never queued, 409 when nothing is running or the agent
   * already has the message.
   */
  app.post(
    '/:conversationId/steers/:steerId/now',
    zValidator('param', SteerParamSchema),
    (c) => {
      const { conversationId, steerId } = c.req.valid('param')
      if (!isTrustedAppRequest(c)) return c.json({ error: 'Forbidden' }, 403)
      const result = conversationRuns.steerNow(conversationId, steerId)
      if (result.ok) {
        return c.json(
          { steer: result.steer, interrupted: result.interrupted },
          202,
        )
      }
      if (result.reason === 'not_running') {
        return c.json(
          { error: 'No agent turn is running', reason: result.reason },
          409,
        )
      }
      return steerMutationResponse({ ok: false, reason: result.reason })
    },
  )
  /**
   * The live run's undelivered instructions, for the queue chips above the
   * composer. Empty (not 404) when nothing is running: an idle conversation
   * simply has nothing queued.
   */
  app.get(
    '/:conversationId/steers',
    zValidator('param', ConversationIdParamSchema),
    (c) => {
      const { conversationId } = c.req.valid('param')
      if (!isTrustedAppRequest(c)) return c.json({ error: 'Forbidden' }, 403)
      c.header('Cache-Control', 'no-store')
      return c.json({ steers: conversationRuns.listSteers(conversationId) })
    },
  )
  /** Rewrites a queued instruction; 409 once the agent has it. */
  app.patch(
    '/:conversationId/steers/:steerId',
    zValidator('param', SteerParamSchema),
    zValidator('json', EditSteerSchema),
    (c) => {
      const { conversationId, steerId } = c.req.valid('param')
      if (!isTrustedAppRequest(c)) return c.json({ error: 'Forbidden' }, 403)
      const { text } = c.req.valid('json')
      return steerMutationResponse(
        conversationRuns.editSteer(conversationId, steerId, text),
      )
    },
  )
  /** Withdraws a queued instruction; 409 once the agent has it. */
  app.delete(
    '/:conversationId/steers/:steerId',
    zValidator('param', SteerParamSchema),
    (c) => {
      const { conversationId, steerId } = c.req.valid('param')
      if (!isTrustedAppRequest(c)) return c.json({ error: 'Forbidden' }, 403)
      return steerMutationResponse(
        conversationRuns.cancelSteer(conversationId, steerId),
      )
    },
  )
  /**
   * The access mode the conversation's next step runs in, so every view of it
   * shows the same one. Null for a chat saved before modes were, and with
   * `known: false` for one the server does not know (yet): every new chat asks
   * once, so that is no error. 503 when it cannot be read just now.
   */
  app.get(
    '/:conversationId/access-mode',
    zValidator('param', ConversationIdParamSchema),
    async (c) => {
      if (!isTrustedAppRequest(c)) return c.json({ error: 'Forbidden' }, 403)
      const { conversationId } = c.req.valid('param')
      const accessMode = await service.getAccessMode(conversationId)
      c.header('Cache-Control', 'no-store')
      if (accessMode === UNREADABLE_MODE) {
        return c.json({ error: 'The access mode could not be read' }, 503)
      }
      return accessMode === undefined
        ? c.json({ accessMode: null, known: false })
        : c.json({ accessMode })
    },
  )
  /** Picks the access mode, also for a run that is already going. */
  app.put(
    '/:conversationId/access-mode',
    zValidator('param', ConversationIdParamSchema),
    zValidator('json', AccessModeRequestSchema),
    async (c) => {
      if (!isTrustedAppRequest(c)) return c.json({ error: 'Forbidden' }, 403)
      const { conversationId } = c.req.valid('param')
      const { accessMode } = c.req.valid('json')
      return (await service.setAccessMode(conversationId, accessMode))
        ? c.json({ accessMode })
        : c.json({ error: 'Conversation not found' }, 404)
    },
  )
  /** Sets, replaces, or clears the conversation's standing goal. */
  app.get(
    '/:conversationId/goal',
    zValidator('param', ConversationIdParamSchema),
    async (c) => {
      const { conversationId } = c.req.valid('param')
      if (!isTrustedAppRequest(c)) return c.json({ error: 'Forbidden' }, 403)
      const state = await hydrateGoal(conversationId)
      return c.json({
        goal: state ?? null,
      })
    },
  )
  app.post(
    '/:conversationId/goal',
    zValidator('param', ConversationIdParamSchema),
    zValidator('json', GoalRequestSchema),
    async (c) => {
      const { conversationId } = c.req.valid('param')
      if (!isTrustedAppRequest(c)) return c.json({ error: 'Forbidden' }, 403)
      const { goal, persist } = c.req.valid('json')
      await hydrateGoal(conversationId)
      if (goal === null) {
        clearGoal(conversationId)
        return c.json({ goal: null })
      }
      const state = setGoal(conversationId, goal, { persist })
      return c.json({ goal: state })
    },
  )
  app.delete(
    '/:conversationId',
    zValidator('param', ConversationIdParamSchema),
    async (c) => {
      const { conversationId } = c.req.valid('param')
      if (service.isAcpSession(conversationId) && !isTrustedAppRequest(c)) {
        return c.json({ error: 'Forbidden' }, 403)
      }
      const result = await service.deleteSession(conversationId)

      if (result.deleted) {
        return c.json({
          success: true,
          message: `Session ${conversationId} deleted`,
          sessionCount: result.sessionCount,
        })
      }

      return c.json(
        { success: false, message: `Session ${conversationId} not found` },
        404,
      )
    },
  )
  return app
}

const SteerWithIdSchema = SteerRequestSchema.extend({
  /** Client id, so the optimistic message and the queue chip share a key. */
  id: z.string().uuid().optional(),
  /** "Steer now": also cut the current turn short. */
  now: z.boolean().optional(),
})

const SteerParamSchema = ConversationIdParamSchema.extend({
  steerId: z.string().min(1).max(64),
})

const EditSteerSchema = z.object({
  text: z.string().trim().min(1),
})

/** The chats a closed tab showed, and those another open tab still shows. */
const ClosedTabChatsSchema = z.object({
  closed: z.array(z.string()),
  shown: z.array(z.string()),
})

const ReplacePanelTabSchema = z.object({
  fromTabId: z.number().int().min(0),
  toTabId: z.number().int().min(0),
})

/**
 * Maps a queue mutation to HTTP. A steer the agent already has (or is being
 * handed right now) is a conflict, not a missing resource: the client keeps
 * showing it as sent rather than as lost.
 */
function steerMutationResponse(result: SteerMutationResult): Response {
  if (result.ok) return Response.json({ steer: result.steer })
  if (result.reason === 'not_found') {
    return Response.json({ error: 'Unknown steer' }, { status: 404 })
  }
  return Response.json(
    {
      error:
        result.reason === 'delivered'
          ? 'Already delivered to the agent'
          : 'Being delivered to the agent',
      reason: result.reason,
    },
    { status: 409 },
  )
}

/**
 * Rebuilds a stored run's request for a resume. The run record holds no
 * credentials, so a native run is hydrated from its stored provider row again,
 * exactly as its original request was. A provider whose key only ever arrived
 * inline cannot be resumed and is reported so.
 */
export function storedRunHydrator(
  providerStore: ChatProviderLookup,
): RunRequestHydrator {
  return async (stored) => {
    // A provider setting the stored row never had (reasoning effort, say) was
    // recorded as null, which the request schema rejects. The row supplies
    // those settings again below, so a null is simply left out.
    const parsed = ChatRequestSchema.safeParse(
      Object.fromEntries(
        Object.entries(stored).filter(([, value]) => value !== null),
      ),
    )
    if (!parsed.success) return { ok: false, reason: 'invalid_request' }
    if (!isRooChatRequest(parsed.data)) {
      return { ok: true, request: parsed.data as AcpChatRequest }
    }
    const hydrated = await hydrateChatProvider(parsed.data, providerStore)
    if (!hydrated.ok) return { ok: false, reason: 'provider_unavailable' }
    if (
      !hydrated.usedStoredProvider &&
      !SERVER_CREDENTIALED_PROVIDERS.has(hydrated.request.provider)
    ) {
      return { ok: false, reason: 'credentials_unavailable' }
    }
    return { ok: true, request: hydrated.request }
  }
}

function isRooChatRequest(request: ChatRequest): request is RooChatRequest {
  return request.target.type === 'browseros'
}

/** Encodes the current background-only panel assignments as reconnectable SSE. */
function panelAssignmentsResponse(
  stream: ReadableStream<ConversationPanelAssignments>,
): Response {
  const encoder = new TextEncoder()
  const body = stream.pipeThrough(
    new TransformStream<ConversationPanelAssignments, Uint8Array>({
      transform(assignments, controller) {
        controller.enqueue(
          encoder.encode(`data: ${JSON.stringify(assignments)}\n\n`),
        )
      },
    }),
  )
  return new Response(body, {
    headers: {
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'Content-Type': 'text/event-stream',
    },
  })
}

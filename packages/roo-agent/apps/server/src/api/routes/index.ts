/**
 * @license
 * Copyright 2025 BrowserOS
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { setOwnServerPort } from '@roo/browser-mcp/tools/own-file'
import { STREAM_SOCKET_PATH } from '@roo/shared/constants/stream-socket'
import { Hono } from 'hono'
import { cors } from 'hono/cors'
import { AcpAgentRuntime } from '../../lib/agents/acp/acp-agent-runtime'
import type { OAuthTokenManager } from '../../lib/clients/oauth/token-manager'
import { DefaultBrowserService } from '../../lib/default-browser/default-browser-service'
import { RunClaims } from '../../lib/schedules/run-claims'
import { runNoticeWriter } from '../../lib/schedules/run-notices'
import { dbScheduledJobRunStore } from '../../lib/schedules/run-store'
import { dbScheduledJobStore } from '../../lib/schedules/schedule-store'
import { LocalTranscriptionService } from '../../lib/transcription/local-transcription'
import {
  installScreenTextRecognizer,
  ScreenTextService,
} from '../../lib/transcription/screen-text'
import { installVideoSpeechTranscriber } from '../../lib/transcription/video-speech'
import { UpdateService } from '../../lib/updates/update-service'
import { requireAppKey } from '../middleware/require-app-key'
import { requireLoopbackHost } from '../middleware/require-loopback-host'
import { requireLoopbackPeer } from '../middleware/require-loopback-peer'
import { requireTrustedOrigin } from '../middleware/require-trusted-origin'
import { ConversationRuns } from '../services/conversation-runs'
import type { KlavisService } from '../services/klavis'
import { BrowserMcpModule } from '../services/mcp/browser-mcp-module'
import type { Env, HttpServerConfig } from '../types'
import { defaultCorsConfig } from '../utils/cors'
import { requireTrustedAppOrigin } from '../utils/request-auth'
import { createAcpxProbeRoutes } from './acpx-probe'
import { createAgentRoutes } from './agents'
import { createAppKeyRoute } from './app-key'
import { createBrowserImportRoutes } from './browser-import'
import { createChatRoutes } from './chat'
import { createConversationRoutes } from './conversations'
import { createDatabaseNoticeRoutes } from './database-notice'
import { createDefaultBrowserRoutes } from './default-browser'
import { createDemoRecordingRoutes } from './demo-recording'
import { createDiagnosticsRoute } from './diagnostics'
import { createFilesRoutes } from './files'
import { createHealthRoute } from './health'
import { createKlavisRoutes } from './klavis'
import { createMcpRoutes } from './mcp'
import { createMcpManagerRoutes } from './mcp-manager'
import { createMemoryRoutes } from './memory'
import { createOAuthRoutes } from './oauth'
import { createPlaybookRoutes } from './playbooks'
import { createPointRoutes } from './point'
import { createProviderRoutes } from './provider'
import { createProviderModelRoutes } from './provider-models'
import { createProvidersRoutes } from './providers'
import { mountRecallAndAskUserRoutes } from './recall-ask-user'
import { createRefinePromptRoutes } from './refine-prompt'
import { createRemoteRoutes } from './remote'
import { createScheduledJobRunRoutes } from './scheduled-job-runs'
import { createScheduledJobRoutes } from './scheduled-jobs'
import { createSearchRoutes } from './search'
import { createSecretsRoutes } from './secrets'
import { createShutdownRoute } from './shutdown'
import { createStatusRoute } from './status'
import { createStreamSocketRoute } from './stream-socket'
import { createTranscribeRoutes } from './transcribe'
import { createUpdatesRoutes } from './updates'
import { createWatchRoutes } from './watches'

interface CreateApiRoutesDeps {
  agentRoutes?: Hono<Env>
  config: HttpServerConfig
  klavis: KlavisService
  onShutdown: () => void
  tokenManager: OAuthTokenManager | null
  /** Work to run once the server is listening (see api/server.ts). */
  registerStartupTask?: (task: () => Promise<void>) => void
}

/** Composes the Roo HTTP API from the existing route factories. */
export function createApiRoutes(deps: CreateApiRoutesDeps): Hono<Env> {
  const { agentRoutes, config, klavis, onShutdown, tokenManager } = deps
  const { browser, rooId, browserSession, port, resourcesDir, version } = config
  const { activity } = config
  const acpRuntime = new AcpAgentRuntime({ serverPort: port, resourcesDir })
  const conversationRuns = new ConversationRuns({ activity })
  let endRun: ((conversationId: string) => Promise<boolean>) | undefined
  const scheduledRunClaims = new RunClaims({
    jobs: dbScheduledJobStore,
    runs: dbScheduledJobRunStore,
    chatAnswer: (conversationId) =>
      conversationRuns.completedAnswer(conversationId),
    chatStatus: (conversationId) =>
      conversationRuns.getSnapshot(conversationId)?.status,
    endChat: async (conversationId) =>
      (await endRun?.(conversationId)) ?? false,
  })
  // Deleting a conversation from History runs the chat service's own
  // cleanup, so its run stops and is not resumed after a restart.
  let cleanUpConversation:
    | ((conversationId: string) => Promise<void>)
    | undefined
  // Deleting an agent ends the chats it is working in.
  let stopAgentRuns: ((agentId: string) => Promise<void>) | undefined
  // One deep module owns every browser-tool lease and execution effect;
  // both /chat and /mcp must share it for loopback calls to recover context.
  const browserMcp = new BrowserMcpModule({
    version,
    browserSession,
    conversationRuns,
    klavis,
    activity,
    executionDir: config.executionDir,
  })
  deps.registerStartupTask?.(() => browserMcp.returnLeftDownloads())
  const resolvedAgentRoutes =
    agentRoutes ??
    createAgentRoutes({
      resourcesDir,
      onDelete: (agentId) =>
        Promise.all([
          stopAgentRuns?.(agentId),
          acpRuntime.deleteAgent(agentId),
        ]),
      onUpdate: (agentId) =>
        acpRuntime.closeAllForAgent(agentId, {
          discardPersistentState: true,
          letTurnsFinish: true,
        }),
    })

  // Registered as statements on a plain Hono<Env> rather than one long method
  // chain. A chain folds every mounted route's schema into one ever-deeper
  // inferred type (MergeSchemaPath over each link), which tsc must also print
  // into this module's declaration whenever an incremental check recomputes
  // its signature; Hono's recursive JSONParsed over the responses then hit
  // TS2589 with no location. Nothing consumes the composed schema (the
  // extension's hc clients use per-route types from rpc.ts), and `use`/`route`
  // mutate the app in place, so registration order and behaviour are unchanged.
  const app = new Hono<Env>()

  // Public transport: CORS, then the bearer-gated phone gateway, then the
  // blanket trusted-origin check that guards everything registered after it.
  app.use('/*', cors(defaultCorsConfig))
  // Remote phone access is mounted before the blanket trusted-origin
  // middleware on purpose: a phone's Origin is its LAN address, which that
  // middleware rejects. The remote module gates every call on its own
  // bearer token and an allowlist instead.
  app.route('/remote', createRemoteRoutes({ serverPort: port, browserSession }))
  // Hono mounts the module at '/remote', so the trailing-slash form a
  // browser may add is not routed; send it to the canonical page.
  app.get('/remote/', (c) => c.redirect('/remote', 302))
  // Everything below answers only this computer, even while phone control
  // also serves the app on the LAN addresses.
  app.use('/*', requireLoopbackPeer())
  app.use('/*', requireLoopbackHost())
  app.use('/*', requireTrustedOrigin())
  // Chrome leaves Origin out of an extension page's GET; those need the key.
  app.use('/*', requireAppKey())
  app.route('/app-key', createAppKeyRoute())
  app.route(
    STREAM_SOCKET_PATH,
    createStreamSocketRoute({
      answer: async (request, env) => app.fetch(request, env),
    }),
  )

  // System and runtime routes behind the trusted-origin check.
  app.route('/system/health', createHealthRoute({ browser }))
  app.route('/system/diagnostics', createDiagnosticsRoute(version))
  app.route('/system/shutdown', createShutdownRoute({ onShutdown }))
  // Compatibility aliases for shipped browsers that still probe root paths
  // while the server binary can update independently during OTA.
  app.route('/health', createHealthRoute({ browser }))
  app.route('/shutdown', createShutdownRoute({ onShutdown }))
  app.route('/status', createStatusRoute({ browser, activity }))
  app.route('/oauth', oauthRoutes(tokenManager))
  app.route('/klavis', createKlavisRoutes({ klavis }))
  app.route(
    '/mcp',
    createMcpRoutes({
      browserMcp,
    }),
  )
  app.route(
    '/mcp-manager',
    createMcpManagerRoutes({
      getMcpUrl: () => `http://127.0.0.1:${port}/mcp`,
      klavis,
    }),
  )
  app.route(
    '/chat',
    createChatRoutes({
      browser,
      browserMcp,
      rooId,
      klavis,
      aiSdkDevtoolsEnabled: config.aiSdkDevtoolsEnabled,
      serverPort: port,
      resourcesDir,
      activity,
      acpRuntime,
      conversationRuns,
      scheduledRunClaims,
      registerRunEnd: (end) => {
        endRun = end
      },
      tellScheduledRun: runNoticeWriter(conversationRuns),
      registerStartupTask: deps.registerStartupTask,
      registerConversationCleanup: (cleanup) => {
        cleanUpConversation = cleanup
      },
      registerAgentStop: (stop) => {
        stopAgentRuns = stop
      },
    }),
  )

  // Protected routes. The extension-origin auth middleware is applied per
  // path prefix (Hono's `/prefix/*` also matches the bare list route), so
  // unregistered paths stay 404 and public routes are untouched. Routes are
  // mounted directly; the typed client derives per-route types from the
  // factories (see rpc.ts), not from this composition.
  app.use('/acpx/probe/*', requireTrustedAppOrigin())
  app.use('/agents/*', requireTrustedAppOrigin())
  app.use('/conversations/*', requireTrustedAppOrigin())
  // Memory is a record of the user's own conversations and preferences.
  // Only the extension may read, edit or clear it.
  app.use('/memory/*', requireTrustedAppOrigin())
  // Playbooks are recorded from the user's conversations.
  app.use('/playbooks/*', requireTrustedAppOrigin())
  // Demonstration recording reads what the user clicks and types in a tab.
  app.use('/demo-recording/*', requireTrustedAppOrigin())
  // Point at it: puts a tab into the element picker and returns a crop of it.
  app.use('/point/*', requireTrustedAppOrigin())
  // Search returns snippets of conversations and memory notes.
  app.use('/search/*', requireTrustedAppOrigin())
  // These carry provider credentials in the clear, so they need the
  // localhost + extension-origin check. The blanket requireTrustedOrigin
  // above only rejects a request that carries a disallowed Origin header;
  // one with no Origin at all passes it. /test-provider reuses a saved
  // credential server-side and /refine-prompt drives an outbound LLM call,
  // so they belong here too.
  app.use('/providers/*', requireTrustedAppOrigin())
  app.use('/test-provider/*', requireTrustedAppOrigin())
  app.use('/refine-prompt/*', requireTrustedAppOrigin())
  // Voice input: carries the user's recorded speech and spends a stored
  // provider credential on it.
  app.use('/transcribe/*', requireTrustedAppOrigin())
  app.use('/scheduled-jobs/*', requireTrustedAppOrigin())
  app.use('/scheduled-job-runs/*', requireTrustedAppOrigin())
  // Agent output files: what the user downloaded or had generated.
  app.use('/files/*', requireTrustedAppOrigin())
  // The message about a replaced database names the user's folder.
  app.use('/database-notice/*', requireTrustedAppOrigin())
  // Download and install replace the running app.
  app.use('/updates/*', requireTrustedAppOrigin())
  // Making Roo the default changes how the computer opens every link.
  app.use('/default-browser', requireTrustedAppOrigin())
  app.use('/default-browser/*', requireTrustedAppOrigin())
  // Watched URLs and their diffs reveal what the user reads and where.
  app.use('/watches/*', requireTrustedAppOrigin())
  // Two-factor keys and saved site sessions (lib/vault).
  app.use('/secrets/*', requireTrustedAppOrigin())
  // Reads other browsers' bookmarks, history and saved passwords on this Mac.
  app.use('/browser-import/*', requireTrustedAppOrigin())

  app.route('/acpx/probe', createAcpxProbeRoutes({ resourcesDir }))
  app.route('/agents', resolvedAgentRoutes)
  app.route(
    '/conversations',
    createConversationRoutes({
      beforeDelete: async (conversationId) => {
        await cleanUpConversation?.(conversationId)
      },
    }),
  )
  app.route('/database-notice', createDatabaseNoticeRoutes())
  app.route('/files', createFilesRoutes())
  // Tools read a file shown at this server's /files/raw from disk.
  setOwnServerPort(port)
  app.route('/memory', createMemoryRoutes())
  app.route('/playbooks', createPlaybookRoutes())
  app.route('/demo-recording', createDemoRecordingRoutes({ browserSession }))
  app.route('/point', createPointRoutes({ browserSession }))
  app.route('/search', createSearchRoutes())
  app.route('/providers/models', createProviderModelRoutes())
  app.route('/providers', createProvidersRoutes())
  app.route('/test-provider', createProviderRoutes({ rooId }))
  app.route('/refine-prompt', createRefinePromptRoutes({ rooId }))
  // One on-device speech service for voice input and the `video`/`audio`
  // tools; roo-ocr reads text in their frames.
  const localTranscription = new LocalTranscriptionService({ resourcesDir })
  installVideoSpeechTranscriber(localTranscription)
  const screenText = new ScreenTextService({ resourcesDir })
  installScreenTextRecognizer(screenText)
  // After startup, in the background: the first screen-text read would
  // otherwise wait while Vision loads its models.
  deps.registerStartupTask?.(() => screenText.warmUp())
  app.route(
    '/transcribe',
    createTranscribeRoutes({ resourcesDir, local: localTranscription }),
  )
  app.route(
    '/scheduled-jobs',
    createScheduledJobRoutes({ claims: scheduledRunClaims }),
  )
  app.route(
    '/scheduled-job-runs',
    createScheduledJobRunRoutes({ claims: scheduledRunClaims }),
  )
  app.route(
    '/updates',
    createUpdatesRoutes({
      service: new UpdateService({ serverVersion: version, resourcesDir }),
      activity,
      browserSession,
    }),
  )
  app.route(
    '/default-browser',
    createDefaultBrowserRoutes({
      service: new DefaultBrowserService({ resourcesDir }),
    }),
  )
  app.route('/watches', createWatchRoutes({ browserSession }))
  app.route('/secrets', createSecretsRoutes())
  app.route('/browser-import', createBrowserImportRoutes())

  // Browsing memory and ask-user: extension origin only, see recall-ask-user.ts.
  return mountRecallAndAskUserRoutes(app, {
    browserSession,
    scheduledRunOf: (conversationId) =>
      scheduledRunClaims.runIdOfChat(conversationId),
  })
}

function oauthRoutes(tokenManager: OAuthTokenManager | null) {
  const app = new Hono<Env>()
  if (tokenManager) return app.route('/', createOAuthRoutes({ tokenManager }))

  return app.all('/*', (c) => c.json({ error: 'OAuth not available' }, 503))
}

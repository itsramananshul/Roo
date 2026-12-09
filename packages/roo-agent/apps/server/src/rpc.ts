import type { createAgentRoutes } from './api/routes/agents'
import type { createConversationRoutes } from './api/routes/conversations'
import type { createDemoRecordingRoutes } from './api/routes/demo-recording'
import type { createMemoryRoutes } from './api/routes/memory'
import type { createPlaybookRoutes } from './api/routes/playbooks'
import type { createPointRoutes } from './api/routes/point'
import type { createProviderModelRoutes } from './api/routes/provider-models'
import type { createProvidersRoutes } from './api/routes/providers'
import type { createRemoteRoutes } from './api/routes/remote'
import type { createScheduledJobRunRoutes } from './api/routes/scheduled-job-runs'
import type { createScheduledJobRoutes } from './api/routes/scheduled-jobs'

// Per-route client contracts for `hc`. Each protected route module is mounted at
// its own path in createApiRoutes, and the extension builds a small typed client
// per domain: hc<ConversationRoutes>(`${serverUrl}/conversations`).
//
// These are derived per-route (not from the whole app) on purpose: the full app
// type overflows the compiler (TS2589) because of /chat's AI-SDK types, and the
// Hono RPC guide recommends splitting so tsserver does not instantiate every
// route at once. Deriving from the factory's ReturnType keeps this type-only (no
// runtime, no wrapper) while tracking the route definitions automatically.
export type ConversationRoutes = ReturnType<typeof createConversationRoutes>
export type MemoryRoutes = ReturnType<typeof createMemoryRoutes>
export type {
  ConversationSummary as MemoryConversationSummary,
  MemoryNote,
  MemoryNoteKind,
  MemorySettings,
} from './lib/memory/memory-store'
export type PlaybookRoutes = ReturnType<typeof createPlaybookRoutes>
export type { Playbook, PlaybookKind } from './lib/playbooks/playbook-store'
export type DemoRecordingRoutes = ReturnType<typeof createDemoRecordingRoutes>
export type { CachedAction } from '@roo/browser-mcp/action-cache/cached-action'
export type PointRoutes = ReturnType<typeof createPointRoutes>
export type AgentRoutes = ReturnType<typeof createAgentRoutes>
export type ProviderRoutes = ReturnType<typeof createProvidersRoutes>
export type ProviderModelRoutes = ReturnType<typeof createProviderModelRoutes>
export type RemoteRoutes = ReturnType<typeof createRemoteRoutes>
export type {
  RemotePairingCode,
  RemoteStatus,
} from './lib/remote/remote-service'
export type {
  RemoteDevice,
  RemoteSettings,
} from './lib/remote/remote-store'
export type ScheduledJobRoutes = ReturnType<typeof createScheduledJobRoutes>
export type ScheduledJobRunRoutes = ReturnType<
  typeof createScheduledJobRunRoutes
>

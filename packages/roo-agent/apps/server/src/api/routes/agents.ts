/**
 * @license
 * Copyright 2025 BrowserOS
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { homedir } from 'node:os'
import { isDeepStrictEqual } from 'node:util'
import { zValidator } from '@hono/zod-validator'
import {
  AcpAgentTypeSchema,
  CustomAcpAgentConfigSchema,
} from '@roo/shared/schemas/agent'
import { Hono } from 'hono'
import { z } from 'zod'
import { agentErrorLog } from '../../lib/agents/acp/start-failure'
import type { AcpAgentDefinition } from '../../lib/agents/agent-types'
import { refreshAgentModels } from '../../lib/agents/discovery/refresh-agent-models'
import {
  catalogKindsOf,
  type DetectedCli,
  type ScanResult,
  scanAndAddAgents,
} from '../../lib/agents/discovery/scan-acp-clis'
import {
  type AcpAgentStore,
  DbAcpAgentStore,
} from '../../lib/agents/storage/acp-agent-store'
import {
  FileRemovedAcpAgentsStore,
  type RemovedAcpAgentsStore,
} from '../../lib/agents/storage/removed-acp-agents'
import { logger } from '../../lib/logger'
import type {
  ServerAcpxProbeInput,
  ServerAcpxProbeResult,
} from '../services/acpx-probe/probeAgent'
import { probeAcpAgent } from '../services/acpx-probe/probeAgent'
import type { Env } from '../types'

const AgentIdParamsSchema = z.object({ agentId: z.string().uuid() })

const CreateAcpAgentSchema = z
  .object({
    name: z.string().trim().min(1).max(80),
    type: AcpAgentTypeSchema,
    modelId: z.string().trim().min(1).optional(),
    reasoningEffort: z.string().trim().min(1).optional(),
    workingDirectory: z.string().trim().min(1).optional(),
    customConfig: CustomAcpAgentConfigSchema.optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.type === 'custom' && !value.customConfig) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'customConfig is required for custom agents',
        path: ['customConfig'],
      })
    }
    if (value.type !== 'custom' && value.customConfig) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'customConfig is only allowed for custom agents',
        path: ['customConfig'],
      })
    }
  })

const UpdateAcpAgentSchema = z
  .object({
    name: z.string().trim().min(1).max(80).optional(),
    modelId: z.string().trim().min(1).nullable().optional(),
    reasoningEffort: z.string().trim().min(1).nullable().optional(),
    workingDirectory: z.string().trim().min(1).nullable().optional(),
    customConfig: CustomAcpAgentConfigSchema.optional(),
  })
  .strict()

type AgentRouteStore = Pick<
  AcpAgentStore,
  'list' | 'get' | 'create' | 'update' | 'delete'
>

export type AcpProbeFn = (
  input: ServerAcpxProbeInput,
) => Promise<ServerAcpxProbeResult>

/**
 * Model lists are what a CLI advertises, so reading one means spawning the
 * adapter and speaking ACP. A panel opening would otherwise pay that cost on
 * every render, so successful probes are cached per agent revision and failed
 * ones only briefly (a broken CLI recovers, and a cached failure would hide it).
 */
const MODELS_CACHE_TTL_MS = 10 * 60 * 1000
const MODELS_CACHE_FAILURE_TTL_MS = 30 * 1000

interface ModelsCacheEntry {
  result: ServerAcpxProbeResult
  expiresAt: number
  fetchedAt: number
}

/** The probe input a saved agent's own settings imply. */
function probeInputFor(
  agent: AcpAgentDefinition,
  resourcesDir?: string | null,
  signal?: AbortSignal,
): ServerAcpxProbeInput {
  const custom = agent.type === 'custom' ? agent.customConfig : undefined
  return {
    type: agent.type,
    command: custom?.command,
    env: custom?.env,
    cwd: agent.workingDirectory ?? homedir(),
    // Without it a packaged build skips its bundled Bun and the model probe
    // falls back to whatever npx the (often minimal GUI) PATH holds.
    resourcesDir,
    // The probe has no time limit of its own; the request signal (picker
    // closed, phone gone) is what stops it and its adapter process.
    ...(signal ? { signal } : {}),
  }
}

/** Whether two versions of an agent run the same way: only looks differ. */
function runsAlike(a: AcpAgentDefinition, b: AcpAgentDefinition): boolean {
  const run = (agent: AcpAgentDefinition) => ({
    ...agent,
    name: undefined,
    updatedAt: undefined,
    customConfig: agent.customConfig && {
      ...agent.customConfig,
      icon: undefined,
    },
  })
  return isDeepStrictEqual(run(a), run(b))
}

export function createAgentRoutes(
  options: {
    store?: AgentRouteStore
    onDelete?: (agentId: string) => Promise<unknown>
    onUpdate?: (agentId: string) => Promise<unknown>
    /** Injected in tests; defaults to the real ACP probe. */
    probe?: AcpProbeFn
    /** Packaged resources, so probes use the bundled Bun like chat does. */
    resourcesDir?: string | null
    /** Injected in tests; defaults to scanning the login-shell PATH. */
    detectClis?: () => Promise<DetectedCli[]>
    /** Agents the user deleted, so a scan does not add them again. */
    removedAgents?: RemovedAcpAgentsStore
  } = {},
) {
  const store = options.store ?? new DbAcpAgentStore()
  const removedAgents = options.removedAgents ?? new FileRemovedAcpAgentsStore()
  const probe: AcpProbeFn = options.probe ?? probeAcpAgent
  const modelsCache = new Map<string, ModelsCacheEntry>()
  // Concurrent scans share one run, so two clicks cannot both create an agent
  // for the same CLI between the list and the create.
  let scanInFlight: Promise<ScanResult> | null = null

  const dropModelCache = (agentId: string) => {
    const prefix = `${agentId}:`
    for (const key of modelsCache.keys()) {
      if (key.startsWith(prefix)) modelsCache.delete(key)
    }
  }

  return (
    new Hono<Env>()
      .get('/', async (c) => c.json({ agents: await store.list() }))
      .post('/', zValidator('json', CreateAcpAgentSchema), async (c) =>
        c.json({ agent: await store.create(c.req.valid('json')) }, 201),
      )
      // Finds ACP-capable CLIs on the login-shell PATH and adds the ones no
      // saved agent covers yet. Existing agents are never edited or removed.
      .post('/scan', async (c) => {
        scanInFlight ??= scanAndAddAgents({
          store,
          removedKinds: () => removedAgents.kinds(),
          ...(options.detectClis ? { detect: options.detectClis } : {}),
        }).finally(() => {
          scanInFlight = null
        })
        try {
          return c.json(await scanInFlight)
        } catch (err) {
          logger.warn('ACP agent scan failed', agentErrorLog(err))
          return c.json(
            { error: err instanceof Error ? err.message : String(err) },
            500,
          )
        }
      })
      // Drops every cached model list and re-probes each agent, reporting
      // per agent. Saved model choices are reported on, never changed.
      .post('/models/refresh', async (c) => {
        modelsCache.clear()
        const agents = await store.list()
        const results = await refreshAgentModels({
          agents,
          probe: (agent) =>
            probe(probeInputFor(agent, options.resourcesDir, c.req.raw.signal)),
          onProbed: (agent, result) => {
            if (result.error?.code === 'cancelled') return
            const now = Date.now()
            modelsCache.set(`${agent.id}:${agent.updatedAt}`, {
              result,
              fetchedAt: now,
              expiresAt:
                now +
                (result.error
                  ? MODELS_CACHE_FAILURE_TTL_MS
                  : MODELS_CACHE_TTL_MS),
            })
          },
        })
        return c.json({ agents: results })
      })
      .get('/:agentId', zValidator('param', AgentIdParamsSchema), async (c) => {
        const agent = await store.get(c.req.valid('param').agentId)
        if (!agent) return c.json({ error: 'Unknown agent' }, 404)
        return c.json({ agent })
      })
      // The models a target can run, read lazily when a picker needs them and
      // cached against the agent's updatedAt so a settings edit fetches afresh.
      .get(
        '/:agentId/models',
        zValidator('param', AgentIdParamsSchema),
        async (c) => {
          const { agentId } = c.req.valid('param')
          const agent = await store.get(agentId)
          if (!agent) return c.json({ error: 'Unknown agent' }, 404)

          const cacheKey = `${agent.id}:${agent.updatedAt}`
          const now = Date.now()
          const cached = modelsCache.get(cacheKey)
          if (cached && cached.expiresAt > now) {
            return c.json({
              ...cached.result,
              cached: true,
              fetchedAt: cached.fetchedAt,
            })
          }

          try {
            const result = await probe(
              probeInputFor(agent, options.resourcesDir, c.req.raw.signal),
            )
            // A cancelled probe says nothing about the agent; don't cache it.
            if (result.error?.code === 'cancelled') {
              return c.json({ ...result, cached: false, fetchedAt: now })
            }
            modelsCache.set(cacheKey, {
              result,
              fetchedAt: now,
              expiresAt:
                now +
                (result.error
                  ? MODELS_CACHE_FAILURE_TTL_MS
                  : MODELS_CACHE_TTL_MS),
            })
            return c.json({ ...result, cached: false, fetchedAt: now })
          } catch (err) {
            logger.warn('ACP model probe crashed', {
              agentId,
              ...agentErrorLog(err),
            })
            return c.json(
              {
                error: {
                  code: 'wrapper_error',
                  message: err instanceof Error ? err.message : String(err),
                },
              },
              500,
            )
          }
        },
      )
      .put(
        '/:agentId',
        zValidator('param', AgentIdParamsSchema),
        zValidator('json', UpdateAcpAgentSchema),
        async (c) => {
          const { agentId } = c.req.valid('param')
          const patch = c.req.valid('json')
          const existing = await store.get(agentId)
          if (!existing) return c.json({ error: 'Unknown agent' }, 404)
          if (patch.customConfig && existing.type !== 'custom') {
            return c.json(
              { error: 'customConfig is only allowed for custom agents' },
              400,
            )
          }
          const agent = await store.update(agentId, patch)
          if (!agent) return c.json({ error: 'Unknown agent' }, 404)
          dropModelCache(agentId)
          // Drop the agent's sessions so the next turn re-spawns with the new
          // command/config. A turn that is running finishes first. An edit that
          // changes nothing about the run, such as a new name, leaves them: the
          // agent would lose what it knows in every open chat.
          if (!runsAlike(existing, agent)) {
            await options.onUpdate?.(agentId).catch((error) => {
              logger.warn('Failed to refresh updated ACP agent sessions', {
                agentId,
                ...agentErrorLog(error),
              })
            })
          }
          return c.json({ agent })
        },
      )
      .delete(
        '/:agentId',
        zValidator('param', AgentIdParamsSchema),
        async (c) => {
          const { agentId } = c.req.valid('param')
          const existing = await store.get(agentId)
          // Before it is gone, or a scan going on could add it again.
          const kinds = existing ? catalogKindsOf(existing) : []
          if (kinds.length > 0) {
            await removedAgents.add(kinds).catch((error) => {
              logger.warn('Failed to remember a deleted ACP agent', {
                agentId,
                ...agentErrorLog(error),
              })
            })
          }
          const deleted = await store.delete(agentId)
          if (!deleted) return c.json({ error: 'Unknown agent' }, 404)
          dropModelCache(agentId)
          await options.onDelete?.(agentId).catch((error) => {
            logger.warn('Failed to close deleted ACP agent sessions', {
              agentId,
              ...agentErrorLog(error),
            })
          })
          return c.json({ success: true })
        },
      )
  )
}

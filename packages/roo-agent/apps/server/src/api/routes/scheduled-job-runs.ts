/**
 * @license
 * Copyright 2025 BrowserOS
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { zValidator } from '@hono/zod-validator'
import { Hono } from 'hono'
import { z } from 'zod'
import { withoutLateReports } from '../../lib/schedules/late-report'
import type { RunClaims } from '../../lib/schedules/run-claims'
import { computeRunDiff } from '../../lib/schedules/run-diff'
import {
  dbScheduledJobRunStore,
  type ScheduledJobRunStore,
  UnknownJobError,
} from '../../lib/schedules/run-store'
import type { Env } from '../types'
import { isTrustedAppRequest } from '../utils/request-auth'

const IdParamSchema = z.object({ runId: z.string().min(1) })

/** The chat, for a run the server was not asked about before it began. */
const StopRunSchema = z.object({ conversationId: z.string().uuid().optional() })

const ToolCallSchema = z.object({
  id: z.string(),
  name: z.string(),
  input: z.unknown(),
  output: z.unknown().optional(),
  error: z.string().optional(),
  timestamp: z.string(),
})

/**
 * Timestamps arrive as epoch numbers. The extension holds ISO strings, so the
 * conversion belongs on its side of this boundary, keeping the database
 * consistent with the other tables here.
 */
const UpsertRunSchema = z.object({
  jobId: z.string().min(1),
  /** The chat the run streams from. */
  conversationId: z.string().optional(),
  status: z.enum(['running', 'completed', 'failed']),
  startedAt: z.number(),
  completedAt: z.number().nullish(),
  result: z.string().nullish(),
  finalResult: z.string().nullish(),
  executionLog: z.string().nullish(),
  toolCalls: z.array(ToolCallSchema).nullish(),
  error: z.string().nullish(),
  /** 1 for a scheduled firing's first attempt, 2+ for its retries. */
  attempt: z.number().int().min(1).optional(),
  /** Who says so: a run can have moved on to another profile. */
  profileId: z.string().optional(),
  createdAt: z.number().optional(),
})

export function createScheduledJobRunRoutes(
  options: {
    store?: ScheduledJobRunStore
    claims?: Pick<RunClaims, 'liveRunIds' | 'stoppedRunIds' | 'stopRun'>
  } = {},
) {
  const store = withoutLateReports(
    options.store ?? dbScheduledJobRunStore,
    options.claims,
  )
  const liveRunIds = () => options.claims?.liveRunIds() ?? []

  return (
    new Hono<Env>()
      .get('/', async (c) => {
        // Read on both sides of the list: a run that ends or starts meanwhile
        // must not look like a "running" row that nobody is doing.
        const before = liveRunIds()
        const runs = await store.list()
        return c.json({
          runs,
          liveRunIds: [...before, ...liveRunIds()],
          stoppedRunIds: options.claims?.stoppedRunIds() ?? [],
        })
      })
      // Works for a run of any browser profile.
      .post(
        '/:runId/stop',
        zValidator('param', IdParamSchema),
        zValidator('json', StopRunSchema),
        async (c) => {
          // Same gate as stopping a chat: a web page must not be able to.
          if (!isTrustedAppRequest(c))
            return c.json({ error: 'Forbidden' }, 403)
          const stopped =
            (await options.claims?.stopRun(
              c.req.valid('param').runId,
              c.req.valid('json').conversationId,
            )) ?? false
          return c.json({ stopped })
        },
      )
      .get('/:runId', zValidator('param', IdParamSchema), async (c) => {
        const run = await store.get(c.req.valid('param').runId)
        if (!run) return c.json({ error: 'Unknown run' }, 404)
        return c.json({ run })
      })
      .put(
        '/:runId',
        zValidator('param', IdParamSchema),
        zValidator('json', UpsertRunSchema),
        async (c) => {
          const input = c.req.valid('json')
          const id = c.req.valid('param').runId
          // The diff is the server's to compute, never the client's to send:
          // only a completed write recomputes it, against the previous completed
          // run, so a running or failed write leaves whatever is stored alone.
          const diffFromPrevious =
            input.status === 'completed'
              ? computeRunDiff(
                  await store.previousCompleted(
                    input.jobId,
                    input.startedAt,
                    id,
                  ),
                  input,
                )
              : undefined
          const run = await store
            .upsert({
              ...input,
              id,
              diffFromPrevious,
              // A run can finish after it was already recorded as interrupted.
              error: input.status === 'completed' ? null : input.error,
            })
            .catch((error) => {
              if (error instanceof UnknownJobError) return null
              throw error
            })
          if (!run) return c.json({ error: 'Unknown scheduled job' }, 404)
          // Every write, not just the first: a run is written twice, when it
          // starts and when it finishes, and pruning is bounded and idempotent.
          // The import path deliberately does not prune, so it stays additive.
          await store.prune(run.jobId)
          return c.json({ run })
        },
      )
      .delete('/:runId', zValidator('param', IdParamSchema), async (c) => {
        const deleted = await store.remove(c.req.valid('param').runId)
        if (!deleted) return c.json({ error: 'Unknown run' }, 404)
        return c.json({ success: true })
      })
  )
}

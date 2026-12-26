/**
 * @license
 * Copyright 2025 BrowserOS
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { zValidator } from '@hono/zod-validator'
import { AcpAgentTypeSchema } from '@roo/shared/schemas/agent'
import { Hono } from 'hono'
import { z } from 'zod'
import { agentErrorLog } from '../../lib/agents/acp/start-failure'
import { logger } from '../../lib/logger'
import {
  MAX_PROBE_TIMEOUT_MS,
  probeAcpAgent,
  type ServerAcpxProbeInput,
  type ServerAcpxProbeResult,
} from '../services/acpx-probe/probeAgent'
import type { Env } from '../types'

export type ProbeAcpAgentFn = (
  input: ServerAcpxProbeInput,
) => Promise<ServerAcpxProbeResult>

const probeRequestSchema = z
  .object({
    type: AcpAgentTypeSchema,
    command: z.string().trim().min(1).optional(),
    env: z.record(z.string(), z.string()).optional(),
    cwd: z.string().trim().min(1).optional(),
    // Optional caller limit; by default the probe runs until it ends or the
    // request is cancelled.
    timeoutMs: z.number().int().min(1_000).max(MAX_PROBE_TIMEOUT_MS).optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.type === 'custom' && !value.command) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'command is required to probe a custom agent',
        path: ['command'],
      })
    }
  })

export function createAcpxProbeRoutes(
  options: { probe?: ProbeAcpAgentFn; resourcesDir?: string | null } = {},
) {
  const probe = options.probe ?? probeAcpAgent
  const resourcesDir = options.resourcesDir
  return new Hono<Env>().post(
    '/',
    zValidator('json', probeRequestSchema),
    async (c) => {
      const body = c.req.valid('json')
      try {
        // The request signal aborts when the client goes away (dialog
        // closed, Cancel), which stops the probe and its adapter process.
        const result = await probe({
          ...body,
          resourcesDir,
          signal: c.req.raw.signal,
        })
        return c.json(result, 200)
      } catch (err) {
        logger.warn('ACP probe wrapper crashed', agentErrorLog(err))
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
}

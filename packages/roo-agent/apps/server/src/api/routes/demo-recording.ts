/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * "Record a demonstration" for the playbooks page:
 *
 *   POST /start {tabId}        start capturing the user's clicks and typing
 *   GET  /active               the running recording, so a reopened page shows it
 *   GET  /:id                  steps so far (the page polls while recording)
 *   POST /:id/stop             stop; returns the steps for review
 *   POST /save {name, steps}   save the reviewed steps as a playbook + cache
 *
 * One recording at a time: starting a new one stops the previous. Recordings
 * live in memory only; the saved playbook is what persists. Capture itself is
 * @roo/browser-mcp's DemoRecording; values typed into secret fields never
 * leave the page, and saving runs the credential guard again.
 */

import { zValidator } from '@hono/zod-validator'
import type { BrowserSession } from '@roo/browser-core/core/session'
import {
  CACHED_ACTION_KINDS,
  describeAction,
} from '@roo/browser-mcp/action-cache/cached-action'
import {
  DemoRecording,
  type DemoStep,
} from '@roo/browser-mcp/action-cache/demo-recorder'
import { MAX_ROW_CHARS } from '@roo/browser-mcp/action-cache/row'
import { Hono } from 'hono'
import { z } from 'zod'
import { redactCachedAction } from '../../lib/action-cache/action-cache-recorder'
import {
  type ActionCacheStore,
  dbActionCacheStore,
} from '../../lib/action-cache/action-cache-store'
import {
  DemonstrationSecretError,
  saveDemonstration,
} from '../../lib/action-cache/demonstration'
import { logger } from '../../lib/logger'
import { redactUrl } from '../../lib/playbooks/playbook-recorder'
import {
  dbPlaybookStore,
  PlaybookConflictError,
  type PlaybookStore,
} from '../../lib/playbooks/playbook-store'
import type { Env } from '../types'

/**
 * Addresses, element names and the labels that quote them can be any length on
 * a real page. This only keeps out a runaway request.
 */
const MAX_TEXT_CHARS = 100_000
/** A step label quotes its value and target, so it may be a little longer. */
const MAX_LABEL_CHARS = MAX_TEXT_CHARS * 2

const StartSchema = z.object({ tabId: z.number().int() })
const IdParamSchema = z.object({ recordingId: z.string().uuid() })

const BBoxSchema = z.object({
  x: z.number(),
  y: z.number(),
  width: z.number(),
  height: z.number(),
})

const LocatorRootSchema = z.object({
  kind: z.enum(['shadow', 'frame']),
  css: z.string().max(1000),
})

const LocatorSchema = z.object({
  role: z.string().max(64),
  name: z.string().max(MAX_TEXT_CHARS),
  css: z.string().max(1000).optional(),
  xpath: z.string().max(1000).optional(),
  rootPath: z.array(LocatorRootSchema).max(16).optional(),
  text: z.string().max(200).optional(),
  tag: z.string().max(64).optional(),
  row: z
    .string()
    .max(MAX_ROW_CHARS * 2)
    .optional(),
  bbox: BBoxSchema.optional(),
  urlPattern: z.string().max(MAX_TEXT_CHARS),
  sensitive: z.boolean().optional(),
})

const ActionSchema = z.object({
  kind: z.enum(CACHED_ACTION_KINDS as [string, ...string[]]),
  locator: LocatorSchema.optional(),
  value: z.string().max(MAX_TEXT_CHARS).nullable().optional(),
  secret: z.boolean().optional(),
  url: z.string().max(MAX_TEXT_CHARS).optional(),
  key: z.string().max(32).optional(),
})

const SaveSchema = z.object({
  name: z.string().trim().min(1).max(120),
  description: z.string().trim().max(500).optional(),
  steps: z
    .array(
      z.object({
        label: z.string().max(MAX_LABEL_CHARS).optional(),
        action: ActionSchema,
      }),
    )
    .min(1)
    .max(300),
})

interface ActiveRecording {
  id: string
  tabId: number
  recording: DemoRecording
  startedAt: number
}

/** Steps as the review screen sees them, redacted the same way the save is. */
function publicSteps(steps: readonly DemoStep[]) {
  return steps.map((step) => {
    const action = redactCachedAction(step.action)
    return { label: describeAction(action), action }
  })
}

export function createDemoRecordingRoutes(options: {
  browserSession: BrowserSession
  playbooks?: PlaybookStore
  cache?: ActionCacheStore
}) {
  const playbooks = options.playbooks ?? dbPlaybookStore
  const cache = options.cache ?? dbActionCacheStore
  let active: ActiveRecording | null = null

  const stopActive = async () => {
    const current = active
    active = null
    if (!current) return null
    const steps = await current.recording.stop().catch((error) => {
      logger.warn('Demonstration recording did not stop cleanly', {
        error: error instanceof Error ? error.message : String(error),
      })
      return current.recording.steps
    })
    return { ...current, steps }
  }

  return new Hono<Env>()
    .post('/start', zValidator('json', StartSchema), async (c) => {
      const { tabId } = c.req.valid('json')
      await stopActive()
      const pageId = (
        await options.browserSession.pages.resolveTabIds([tabId])
      ).get(tabId)
      if (pageId === undefined) {
        return c.json({ error: 'That tab is not available to record.' }, 404)
      }
      try {
        const recording = await DemoRecording.start(
          options.browserSession,
          pageId,
        )
        active = {
          id: crypto.randomUUID(),
          tabId,
          recording,
          startedAt: Date.now(),
        }
        return c.json(
          {
            recordingId: active.id,
            startUrl: redactUrl(recording.startUrl),
            steps: publicSteps(recording.steps),
          },
          201,
        )
      } catch (error) {
        return c.json(
          {
            error: `Could not start recording: ${error instanceof Error ? error.message : String(error)}`,
          },
          500,
        )
      }
    })
    .get('/active', (c) => {
      if (!active) {
        return c.json(null, 200)
      }
      return c.json({
        recordingId: active.id,
        tabId: active.tabId,
        startedAt: active.startedAt,
        startUrl: redactUrl(active.recording.startUrl),
        steps: publicSteps(active.recording.steps),
      })
    })
    .get('/:recordingId', zValidator('param', IdParamSchema), (c) => {
      const { recordingId } = c.req.valid('param')
      if (!active || active.id !== recordingId) {
        return c.json({ error: 'That recording is not running.' }, 404)
      }
      return c.json({
        recordingId,
        tabId: active.tabId,
        startedAt: active.startedAt,
        steps: publicSteps(active.recording.steps),
      })
    })
    .post(
      '/:recordingId/stop',
      zValidator('param', IdParamSchema),
      async (c) => {
        const { recordingId } = c.req.valid('param')
        if (!active || active.id !== recordingId) {
          return c.json({ error: 'That recording is not running.' }, 404)
        }
        const stopped = await stopActive()
        return c.json({
          recordingId,
          startUrl: stopped ? redactUrl(stopped.recording.startUrl) : '',
          steps: publicSteps(stopped?.steps ?? []),
        })
      },
    )
    .post('/save', zValidator('json', SaveSchema), async (c) => {
      const body = c.req.valid('json')
      try {
        const playbook = await saveDemonstration(
          {
            name: body.name,
            description: body.description,
            steps: body.steps.map((step) => ({
              label: step.label,
              action: step.action as DemoStep['action'],
            })),
          },
          { playbooks, cache },
        )
        return c.json(playbook, 201)
      } catch (error) {
        if (error instanceof DemonstrationSecretError) {
          return c.json({ error: error.message }, 422)
        }
        if (error instanceof PlaybookConflictError) {
          return c.json({ error: error.message }, 409)
        }
        throw error
      }
    })
}

export type DemoRecordingRoutes = ReturnType<typeof createDemoRecordingRoutes>

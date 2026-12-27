/**
 * "Point at it" for the side panel: the user picks an element in a tab and
 * the chat gets its role, name, ref and a cropped screenshot.
 *
 *   POST /start {tabId, prompt?}   put the tab into the element picker
 *   GET  /:pickId                  waiting | picked | cancelled (polled)
 *   POST /:pickId/cancel           switch the picker off
 *
 * One pick at a time: starting another cancels the previous. The picker is
 * @roo/browser-mcp's pickElement (the same one the agent's `point` tool
 * uses); nothing on the page is clicked. The panel cancels when the user does,
 * and a pick nobody has polled for a few seconds is cancelled too.
 */

import { zValidator } from '@hono/zod-validator'
import type { BrowserSession } from '@roo/browser-core/core/session'
import { type PickOutcome, pickElement } from '@roo/browser-mcp/tools/point'
import { Hono } from 'hono'
import { z } from 'zod'
import type { Env } from '../types'

const StartSchema = z.object({
  tabId: z.number().int(),
  prompt: z.string().trim().max(200).optional(),
})
const IdParamSchema = z.object({ pickId: z.string().uuid() })

/** A pick nobody has polled for this long is cancelled. */
const PICK_IDLE_MS = 5_000

interface ActivePick {
  id: string
  tabId: number
  abort: AbortController
  outcome?: PickOutcome
  error?: string
  idleTimer?: ReturnType<typeof setTimeout>
}

export function createPointRoutes(options: {
  browserSession: BrowserSession
  idleMs?: number
}) {
  const idleMs = options.idleMs ?? PICK_IDLE_MS
  let active: ActivePick | null = null
  const replaced = new Set<string>()

  const clearIdle = (pick: ActivePick) => {
    if (pick.idleTimer) clearTimeout(pick.idleTimer)
    pick.idleTimer = undefined
  }
  const armIdle = (pick: ActivePick) => {
    clearIdle(pick)
    pick.idleTimer = setTimeout(() => {
      if (active?.id !== pick.id || pick.outcome || pick.error) return
      pick.abort.abort()
    }, idleMs)
    ;(pick.idleTimer as { unref?: () => void }).unref?.()
  }
  const cancelActive = (rememberReplaced = false) => {
    if (!active) return
    clearIdle(active)
    if (!active.outcome && !active.error) {
      if (rememberReplaced) {
        replaced.add(active.id)
        if (replaced.size > 50) {
          const oldest = replaced.values().next().value
          if (oldest) replaced.delete(oldest)
        }
      }
      active.abort.abort()
    }
  }

  return new Hono<Env>()
    .post('/start', zValidator('json', StartSchema), async (c) => {
      const { tabId, prompt } = c.req.valid('json')
      cancelActive(true)
      const pageId = (
        await options.browserSession.pages.resolveTabIds([tabId])
      ).get(tabId)
      if (pageId === undefined) {
        return c.json({ error: 'That tab is not available.' }, 404)
      }
      const pick: ActivePick = {
        id: crypto.randomUUID(),
        tabId,
        abort: new AbortController(),
      }
      active = pick
      armIdle(pick)
      pickElement(options.browserSession, pageId, {
        prompt: prompt || 'click the element you mean',
        signal: pick.abort.signal,
      }).then(
        (outcome) => {
          clearIdle(pick)
          pick.outcome = outcome
        },
        (error) => {
          clearIdle(pick)
          pick.error = error instanceof Error ? error.message : String(error)
        },
      )
      return c.json({ pickId: pick.id, tabId }, 201)
    })
    .get('/:pickId', zValidator('param', IdParamSchema), (c) => {
      const { pickId } = c.req.valid('param')
      if (replaced.has(pickId)) {
        return c.json({
          pickId,
          status: 'cancelled',
          reason: 'Replaced by another pick.',
        })
      }
      if (!active || active.id !== pickId) {
        return c.json({ error: 'That pick is not running.' }, 404)
      }
      if (active.error) {
        return c.json({ pickId, status: 'error', error: active.error })
      }
      if (!active.outcome) {
        armIdle(active)
        return c.json({ pickId, status: 'waiting' })
      }
      return c.json({ pickId, ...active.outcome })
    })
    .post('/:pickId/cancel', zValidator('param', IdParamSchema), (c) => {
      const { pickId } = c.req.valid('param')
      if (active?.id === pickId) cancelActive()
      return c.json({ pickId, status: 'cancelled' })
    })
}

export type PointRoutes = ReturnType<typeof createPointRoutes>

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
 * uses); nothing on the page is clicked. There is no time limit: the panel
 * cancels when the user does.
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

interface ActivePick {
  id: string
  tabId: number
  abort: AbortController
  outcome?: PickOutcome
  error?: string
}

export function createPointRoutes(options: { browserSession: BrowserSession }) {
  let active: ActivePick | null = null

  const cancelActive = () => {
    if (active && !active.outcome && !active.error) active.abort.abort()
  }

  return new Hono<Env>()
    .post('/start', zValidator('json', StartSchema), async (c) => {
      const { tabId, prompt } = c.req.valid('json')
      cancelActive()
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
      pickElement(options.browserSession, pageId, {
        prompt: prompt || 'click the element you mean',
        signal: pick.abort.signal,
      }).then(
        (outcome) => {
          pick.outcome = outcome
        },
        (error) => {
          pick.error = error instanceof Error ? error.message : String(error)
        },
      )
      return c.json({ pickId: pick.id, tabId }, 201)
    })
    .get('/:pickId', zValidator('param', IdParamSchema), (c) => {
      const { pickId } = c.req.valid('param')
      if (!active || active.id !== pickId) {
        return c.json({ error: 'That pick is not running.' }, 404)
      }
      if (active.error) {
        return c.json({ pickId, status: 'error', error: active.error })
      }
      if (!active.outcome) return c.json({ pickId, status: 'waiting' })
      return c.json({ pickId, ...active.outcome })
    })
    .post('/:pickId/cancel', zValidator('param', IdParamSchema), (c) => {
      const { pickId } = c.req.valid('param')
      if (active?.id === pickId) cancelActive()
      return c.json({ pickId, status: 'cancelled' })
    })
}

export type PointRoutes = ReturnType<typeof createPointRoutes>

/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

/**
 * The human side of the `ask_user` tool.
 *
 * GET /pending lists open questions (optionally for one conversation); the
 * side panel polls it while a run is active and the phone page polls it
 * through the remote proxy. GET /events is a server-sent stream of the same
 * list on every change, which the extension background uses to raise a
 * desktop notification. POST /:id/answer resolves the waiting tool call.
 * Extension-origin only; the phone reaches /pending and /answer through the
 * remote gateway's allowlist, which re-issues calls with the extension origin.
 */

import { zValidator } from '@hono/zod-validator'
import { Hono } from 'hono'
import { z } from 'zod'
import {
  type AskUserBroker,
  type AskUserRequest,
  askUserBroker,
  MAX_ASK_ANSWER_CHARS,
} from '../../lib/ask-user/ask-user-broker'
import type { Env } from '../types'

/**
 * Comment frames keep idle proxies from closing the stream, and keep the
 * extension's background worker alive: it is stopped after about 30 s without
 * activity, so the ping must come well inside that.
 */
const HEARTBEAT_MS = 10_000

const PendingQuerySchema = z.object({
  conversationId: z.string().min(1).max(128).optional(),
})

const IdParamSchema = z.object({ id: z.string().uuid() })

const AnswerSchema = z.object({
  text: z
    .string()
    .max(
      MAX_ASK_ANSWER_CHARS,
      `Too long: an answer can have up to ${MAX_ASK_ANSWER_CHARS.toLocaleString('en-US')} characters`,
    )
    .optional(),
  choice: z.string().max(MAX_ASK_ANSWER_CHARS).optional(),
  approved: z.boolean().optional(),
  done: z.boolean().optional(),
  declined: z.boolean().optional(),
})

export interface AskUserRouteDeps {
  broker?: AskUserBroker
  /** The scheduled run a chat belongs to, whose result page shows the card. */
  scheduledRunOf?: (conversationId: string) => string | undefined
}

function sseFrame(
  requests: AskUserRequest[],
  decorate: (request: AskUserRequest) => AskUserRequest = (request) => request,
): string {
  return `data: ${JSON.stringify({ requests: requests.map(decorate) })}\n\n`
}

export function createAskUserRoutes(deps: AskUserRouteDeps = {}) {
  const broker = deps.broker ?? askUserBroker
  const withScheduledRun = (request: AskUserRequest) => {
    const scheduledRunId =
      request.conversationId && deps.scheduledRunOf?.(request.conversationId)
    return scheduledRunId ? { ...request, scheduledRunId } : request
  }
  const frame = (requests: AskUserRequest[]) =>
    sseFrame(requests, withScheduledRun)

  return new Hono<Env>()
    .get('/pending', zValidator('query', PendingQuerySchema), (c) => {
      c.header('Cache-Control', 'no-store')
      return c.json({
        requests: broker
          .list(c.req.valid('query').conversationId)
          .map(withScheduledRun),
      })
    })
    .get('/events', (c) => {
      const encoder = new TextEncoder()
      let cleanup = () => {}
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          const send = (text: string) => {
            try {
              controller.enqueue(encoder.encode(text))
            } catch {
              cleanup()
            }
          }
          send(frame(broker.list()))
          const unsubscribe = broker.subscribe((requests) =>
            send(frame(requests)),
          )
          const heartbeat = setInterval(() => send(': ping\n\n'), HEARTBEAT_MS)
          cleanup = () => {
            clearInterval(heartbeat)
            unsubscribe()
          }
          c.req.raw.signal.addEventListener('abort', () => cleanup(), {
            once: true,
          })
        },
        cancel() {
          cleanup()
        },
      })
      return new Response(body, {
        headers: {
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
          'Content-Type': 'text/event-stream',
        },
      })
    })
    .post(
      '/:id/answer',
      zValidator('param', IdParamSchema),
      // The card and the phone page show `error` as it is, so it must be text.
      zValidator('json', AnswerSchema, (result, c) =>
        result.success
          ? undefined
          : c.json({ error: result.error.issues[0].message }, 400),
      ),
      (c) => {
        const result = broker.answer(
          c.req.valid('param').id,
          c.req.valid('json'),
        )
        if (result.ok) return c.json({ ok: true })
        if (result.reason === 'not-found') {
          // Already answered elsewhere (panel vs phone) or the run stopped.
          return c.json({ error: 'This question is no longer open' }, 404)
        }
        return c.json({ error: result.message }, 400)
      },
    )
}

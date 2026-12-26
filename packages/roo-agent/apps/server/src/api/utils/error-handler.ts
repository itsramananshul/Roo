/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import type { ErrorHandler } from 'hono'
import { HTTPException } from 'hono/http-exception'
import type { ContentfulStatusCode } from 'hono/utils/http-status'
import { toChatError } from '../../agent/chat-error'
import { HttpAgentError } from '../../agent/errors'
import {
  agentErrorLog,
  comesFromAgent,
} from '../../lib/agents/acp/start-failure'
import { logger } from '../../lib/logger'

/** The app-wide `onError`: maps a thrown error to its JSON response. */
export const handleAppError: ErrorHandler = (err, c) => {
  const error = err as Error

  if (error instanceof HttpAgentError) {
    logger.warn('HTTP Agent Error', {
      name: error.name,
      message: error.message,
      code: error.code,
      statusCode: error.statusCode,
    })
    return c.json(error.toJSON(), error.statusCode as ContentfulStatusCode)
  }

  // Hono's own refusals (a malformed JSON body in a validator, ...) carry the
  // status they mean; a bad request is the caller's fault, not a 500.
  if (error instanceof HTTPException) {
    if (error.res) return error.getResponse()
    const statusCode = error.status as ContentfulStatusCode
    const log = statusCode >= 500 ? logger.error : logger.warn
    log.call(logger, 'HTTP request rejected', {
      message: error.message,
      statusCode,
    })
    return c.json(
      {
        error: {
          name: 'HTTPException',
          message: error.message,
          statusCode,
        },
      },
      statusCode,
    )
  }

  logger.error(
    'Unhandled Error',
    comesFromAgent(error)
      ? agentErrorLog(error)
      : { message: error.message, stack: error.stack },
  )

  // Same envelope the chat stream emits, so the client parses failures that
  // happen before streaming starts with the one parser it already has.
  // `name`/`statusCode` are kept for callers that read the previous shape.
  const chatError = toChatError(error)
  return c.json(
    {
      error: {
        ...chatError,
        name: 'InternalServerError',
        statusCode: chatError.statusCode ?? 500,
      },
    },
    500,
  )
}

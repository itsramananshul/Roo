/**
 * @license
 * Copyright 2025 BrowserOS
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { websocket } from 'hono/bun'
import type { ContentfulStatusCode } from 'hono/utils/http-status'
import { toChatError } from '../agent/chat-error'
import { HttpAgentError } from '../agent/errors'
import { initializeOAuth, shutdownOAuth } from '../lib/clients/oauth'
import { getDataDir } from '../lib/data-dir'
import { getDb } from '../lib/db'
import { logger } from '../lib/logger'
import { onRemoteEnabled } from '../lib/remote/remote-service'
import { dbRemoteStore } from '../lib/remote/remote-store'
import { reserveWatchLoopbackPort } from '../lib/watches/watch-input'
import { PageWatchRunner } from '../lib/watches/watch-runner'
import { LanListeners } from './lan-listeners'
import { createApiRoutes } from './routes'
import {
  FileConnectedAppsStore,
  KlavisApiKeyStore,
  KlavisService,
} from './services/klavis'
import { RUN_RECOVERY_LIMITS } from './services/run-recovery'
import { ServerActivity } from './services/server-activity'
import type { HttpServerConfig } from './types'

/** Checks the loopback bind before Bun.serve so startup errors stay explicit. */
async function assertPortAvailable(port: number): Promise<void> {
  const net = await import('node:net')
  return new Promise((resolve, reject) => {
    const probe = net.createServer()

    probe.once('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'EADDRINUSE') {
        reject(
          Object.assign(new Error(`Port ${port} is already in use`), {
            code: 'EADDRINUSE',
          }),
        )
      } else {
        reject(err)
      }
    })

    probe.listen({ port, host: '127.0.0.1', exclusive: true }, () => {
      probe.close(() => resolve())
    })
  })
}

/** Creates the Hono app and Bun server after wiring process-level dependencies. */
export async function createHttpServer(config: HttpServerConfig) {
  // Loopback only: the extension, launcher and agents all connect locally.
  // Phone control adds LAN listeners while it is on (lan-listeners.ts).
  const { port, host = '127.0.0.1', rooId } = config
  const { onShutdown } = config

  let lanListeners: LanListeners | undefined
  let unsubscribeRemote: (() => void) | undefined

  const tokenManager = rooId ? initializeOAuth(getDb(), rooId) : null
  if (!rooId) shutdownOAuth()

  const klavis = new KlavisService({
    rooId,
    apiKeyStore: new KlavisApiKeyStore({ dataDir: getDataDir }),
    connectedAppsStore: new FileConnectedAppsStore({ dataDir: getDataDir }),
  })
  // Connects only when the user has connected apps; otherwise no call goes
  // out until they open Connect apps.
  await klavis.reloadApiKey()

  const activity = new ServerActivity()

  // Checks due page watches each minute through the user's browser. Started
  // once the HTTP server is listening, stopped with the rest on shutdown.
  reserveWatchLoopbackPort(config.port)
  const pageWatchRunner = new PageWatchRunner({
    browserSession: config.browserSession,
  })

  // Work that needs the server listening first: a resumed agent run calls
  // its browser tools through this server's own loopback MCP endpoint.
  const startupTasks: (() => Promise<void>)[] = []
  const app = createApiRoutes({
    config: { ...config, activity },
    klavis,
    tokenManager,
    registerStartupTask: (task) => {
      startupTasks.push(task)
    },
    onShutdown: () => {
      unsubscribeRemote?.()
      lanListeners?.stop()
      shutdownOAuth()
      void klavis.stop()
      pageWatchRunner.stop()
      onShutdown?.()
    },
  })

  app.onError((err, c) => {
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

    logger.error('Unhandled Error', {
      message: error.message,
      stack: error.stack,
    })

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
  })

  await assertPortAvailable(port)

  const serve = (hostname: string) =>
    Bun.serve({
      fetch: (request, server) => app.fetch(request, { server }),
      port,
      hostname,
      idleTimeout: 0,
      websocket,
    })
  const server = serve(host)

  logger.info('Consolidated HTTP Server started', { port, host })

  // A server bound to every interface already reaches the LAN.
  if (host === '127.0.0.1' || host === 'localhost') {
    const lan = new LanListeners({ port, listen: serve })
    lanListeners = lan
    unsubscribeRemote = onRemoteEnabled((enabled) => lan.sync(enabled))
    void dbRemoteStore
      .getSettings()
      .then((settings) => lan.sync(settings.enabled))
      .catch((error) => {
        logger.warn('Could not read the phone control setting', {
          error: error instanceof Error ? error.message : String(error),
        })
      })
  }
  pageWatchRunner.start()
  // The browser (CDP) is connected before this server is created. The short
  // wait lets the extension reconnect so resumed runs get their tab groups.
  const startupTimer = setTimeout(() => {
    for (const task of startupTasks) {
      void task().catch((error) => {
        logger.warn('Startup task failed', {
          error: error instanceof Error ? error.message : String(error),
        })
      })
    }
  }, RUN_RECOVERY_LIMITS.START_DELAY_MS)
  ;(startupTimer as { unref?: () => void }).unref?.()

  if (config.aiSdkDevtoolsEnabled) {
    logger.info(
      'AI SDK DevTools enabled — run `npx @ai-sdk/devtools` to open the viewer',
    )
  }

  return {
    app,
    server,
    config,
  }
}

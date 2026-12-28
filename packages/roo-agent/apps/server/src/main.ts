/**
 * @license
 * Copyright 2025 BrowserOS
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import fs from 'node:fs'
import path from 'node:path'
import { CdpBackend } from '@roo/browser-core/backends/cdp'
import { Browser } from '@roo/browser-core/browser'
import type { BrowserSession } from '@roo/browser-core/core/session'
import { EXIT_CODES } from '@roo/shared/constants/exit-codes'
import { readEnv } from '@roo/shared/env/roo-env'
import { createHttpServer } from './api/server'
import { endAllProbeAgents } from './api/services/acpx-probe/probeAgent'
import type { ServerConfig } from './config'
import { endAllAgentProcesses } from './lib/agents/acp/acp-agent-runtime'
import {
  forgetExcludedPages,
  purgeExpired,
} from './lib/browsing-memory/browsing-store'
import { DbConversationStore } from './lib/conversations/conversation-store'
import {
  cleanOldSessions,
  ensureDataDir,
  getDataDir,
  getDbPath,
  migrateLegacyDataDir,
  removeServerConfigSync,
  writeServerConfig,
} from './lib/data-dir'
import { initializeDb } from './lib/db'
import { identity } from './lib/identity'
import { removeIncognitoLeftovers } from './lib/incognito-files'
import {
  hasInstallationId,
  loadOrCreateInstallationId,
} from './lib/installation-id'
import { logger } from './lib/logger'
import { selfHealMcpLinks } from './lib/mcp-manager'
import { printError } from './lib/output-guard'
import { isPortInUseError } from './lib/port-binding'
import {
  removePrivateFileLeftovers,
  removeTemporaryFolderLeftovers,
} from './lib/private-file-leftovers'
import { endAllRunningCommands } from './lib/process-tree/running-commands'
import { VERSION } from './version'

const BROWSING_MEMORY_PURGE_INTERVAL_MS = 60 * 60_000

export class Application {
  private config: ServerConfig

  constructor(config: ServerConfig) {
    this.config = config
  }

  private browserSession: BrowserSession | undefined
  private purgeTimer: ReturnType<typeof setInterval> | undefined

  async start(): Promise<void> {
    logger.info(`Starting Roo Server v${VERSION}`)
    logger.debug('Directory config', {
      executionDir: path.resolve(this.config.executionDir),
      resourcesDir: path.resolve(this.config.resourcesDir),
    })

    await this.initCoreServices()

    if (!this.config.cdpPort) {
      logger.error('CDP port is required in the sidecar config')
      process.exit(EXIT_CODES.GENERAL_ERROR)
    }

    const cdp = new CdpBackend({ port: this.config.cdpPort })
    try {
      logger.debug(`Connecting to CDP on port ${this.config.cdpPort}`)
      await cdp.connect()
      logger.info(`Connected to CDP on port ${this.config.cdpPort}`)
    } catch (error) {
      return this.handleStartupError('CDP', this.config.cdpPort, error)
    }

    const browser = new Browser(cdp)
    const browserSession = browser.session
    this.browserSession = browserSession

    try {
      await createHttpServer({
        port: this.config.serverPort,
        version: VERSION,
        browser,
        browserSession,
        rooId: identity.getRooId(),
        executionDir: this.config.executionDir,
        resourcesDir: this.config.resourcesDir,
        aiSdkDevtoolsEnabled: this.config.aiSdkDevtoolsEnabled,
        onShutdown: () => this.stop('shutdown-endpoint'),
      })
    } catch (error) {
      this.handleStartupError('HTTP server', this.config.serverPort, error)
    }

    try {
      await writeServerConfig({
        server_port: this.config.serverPort,
        cdp_port: this.config.cdpPort ?? undefined,
        url: `http://127.0.0.1:${this.config.serverPort}`,
        server_version: VERSION,
        browser_version: this.config.instanceRooVersion,
        chromium_version: this.config.instanceChromiumVersion,
        install_id: identity.getRooId(),
      })
    } catch (error) {
      logger.warn('Failed to write server config for auto-discovery', {
        error: error instanceof Error ? error.message : String(error),
      })
    }

    // Boot self-heal for the MCP integration. First drops Roo
    // from any agent no longer in the curated surface, then repairs
    // every remaining agent's Roo MCP URL against the proxy URL
    // external clients actually reach. Only the launching process knows
    // that URL, because the proxy port can differ from the agent server's
    // own `serverPort`. Roo's launchers pass it via `ROO_MCP_PUBLIC_URL`;
    // without it the URL repair is skipped, otherwise we'd rewrite every
    // agent config with the wrong port. The non-curated cleanup needs no URL
    // and always runs. The UI's install flow records the correct URL
    // per click; this is the boot-time recovery path.
    const publicMcpUrl = readEnv('ROO_MCP_PUBLIC_URL')
    selfHealMcpLinks({ currentUrl: publicMcpUrl }).catch((err) => {
      logger.warn('MCP manager self-heal failed; agent configs may be stale', {
        error: err instanceof Error ? err.message : String(err),
      })
    })
    if (!publicMcpUrl) {
      logger.debug(
        'MCP manager URL reconcile skipped — ROO_MCP_PUBLIC_URL not set',
      )
    }

    logger.info(
      `HTTP server listening on http://127.0.0.1:${this.config.serverPort}`,
    )
    logger.info(
      `Health endpoint: http://127.0.0.1:${this.config.serverPort}/system/health`,
    )

    this.logStartupSummary()
  }

  stop(reason?: string): void {
    logger.info('Shutting down server...', { reason })
    clearInterval(this.purgeTimer)
    removeServerConfigSync()

    endAllRunningCommands()
    endAllAgentProcesses()
    endAllProbeAgents()

    // Immediate exit keeps the port free; signal exits stay non-zero so Chromium restarts us.
    const code =
      reason === 'SIGTERM' || reason === 'SIGINT'
        ? EXIT_CODES.SIGNAL_KILL
        : EXIT_CODES.SUCCESS
    // Nothing of Roo stays in the pages; that takes a moment at most.
    const pagesLeft = this.browserSession?.downloadCauses.stop()
    if (pagesLeft) void pagesLeft.finally(() => process.exit(code))
    else process.exit(code)
  }

  private async initCoreServices(): Promise<void> {
    this.configureLogDirectory()
    migrateLegacyDataDir()
    await ensureDataDir()
    // Not awaited: tidying up must not hold up the start.
    void removePrivateFileLeftovers()
    void removeTemporaryFolderLeftovers()
    await cleanOldSessions()

    initializeDb({
      dbPath: getDbPath(),
      resourcesDir: this.config.resourcesDir,
      // The ID is written after the first successful start.
      usedBefore: hasInstallationId(getDataDir()),
    })
    const conversations = new DbConversationStore()
    await removeIncognitoLeftovers(
      async (id) => (await conversations.get(id)) !== null,
    )

    try {
      await forgetExcludedPages()
      await purgeExpired()
    } catch (error) {
      logger.warn('Could not clear pages of never-remember sites', {
        error: error instanceof Error ? error.message : String(error),
      })
    }
    this.purgeTimer = setInterval(() => {
      void purgeExpired().catch((error) => {
        logger.warn('Browsing memory purge failed', {
          error: error instanceof Error ? error.message : String(error),
        })
      })
    }, BROWSING_MEMORY_PURGE_INTERVAL_MS)
    this.purgeTimer.unref?.()

    let installationId: string | undefined
    try {
      installationId = await loadOrCreateInstallationId(getDataDir())
    } catch (error) {
      // Preserve malformed state instead of silently rotating identity. The
      // server remains usable with an ephemeral functional ID until the file
      // is repaired.
      logger.error('Installation identity unavailable', {
        error: error instanceof Error ? error.message : String(error),
      })
    }

    identity.initialize({
      installId: installationId,
    })

    const rooId = identity.getRooId()
    logger.info('Roo ID initialized', {
      rooId: rooId.slice(0, 12),
      durable: !!installationId,
    })
  }

  private configureLogDirectory(): void {
    const logDir = this.config.executionDir
    const resolvedDir = path.isAbsolute(logDir)
      ? logDir
      : path.resolve(process.cwd(), logDir)

    try {
      fs.mkdirSync(resolvedDir, { recursive: true })
      logger.setLogFile(resolvedDir)
    } catch (error) {
      printError(
        `Failed to configure log directory ${resolvedDir}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      )
    }
  }

  private handleStartupError(
    serverName: string,
    port: number,
    error: unknown,
  ): never {
    const errorMsg = error instanceof Error ? error.message : String(error)
    logger.error(`Failed to start ${serverName}`, { port, error: errorMsg })
    printError(
      `[FATAL] Failed to start ${serverName} on port ${port}: ${errorMsg}`,
    )

    if (isPortInUseError(error)) {
      printError(
        `[FATAL] Port ${port} is already in use. Chromium should try a different port.`,
      )
      process.exit(EXIT_CODES.PORT_CONFLICT)
    }

    process.exit(EXIT_CODES.GENERAL_ERROR)
  }

  private logStartupSummary(): void {
    logger.info('')
    logger.info('Services running:')
    logger.info(`  HTTP Server: http://127.0.0.1:${this.config.serverPort}`)
    logger.info('')
  }
}

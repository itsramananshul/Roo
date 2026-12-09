/**
 * @license
 * Copyright 2025 BrowserOS
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import type { McpServer } from '@modelcontextprotocol/server'
import { KLAVIS_PROXY_RETRY_BACKOFF_MS } from '@roo/shared/constants/timeouts'
import type { ToolSet } from 'ai'
import { logger } from '../../../lib/logger'
import type { KlavisApiKeySource, KlavisApiKeyStore } from './api-key-store'
import {
  getConnectorCatalog,
  getConnectorServerNames,
  isSupportedConnector,
} from './catalog'
import { KlavisClient } from './client'
import {
  buildConnectorInventory,
  getAuthUrlForServer,
  selectedServerNames,
} from './connector-state'
import { KlavisStrataCache } from './strata-cache'
import {
  type ConnectKlavisStrataSessionDeps,
  connectKlavisStrataSession,
} from './strata-session'
import {
  buildKlavisToolSet,
  type KlavisMcpRegistrationOptions,
  registerKlavisTools,
} from './tool-adapters'
import type {
  ConnectorConnectionIntent,
  ConnectorInventory,
  ConnectorToolScope,
  KlavisDisabledReason,
  KlavisProxyStatus,
  KlavisSessionHandle,
  SubmitApiKeyInput,
  UserIntegration,
} from './types'

/** Thrown when connectors are used before Klavis is configured. */
export class KlavisNotConfiguredError extends Error {
  constructor(
    readonly reason: KlavisDisabledReason,
    message: string,
  ) {
    super(message)
    this.name = 'KlavisNotConfiguredError'
  }
}

export const KLAVIS_MISSING_API_KEY_MESSAGE =
  'App connectors use your own Klavis account. Add your Klavis API key in Settings > Connect apps (get one at https://www.klavis.ai).'

const MISSING_INSTALL_ID_MESSAGE =
  'App connectors are unavailable because this installation has no ID yet.'

function disabledStatus(
  browserosId: string | undefined,
  apiKey: string | undefined,
): Extract<KlavisProxyStatus, { state: 'disabled' }> | null {
  if (!browserosId) {
    return {
      state: 'disabled',
      reason: 'missing_install_id',
      message: MISSING_INSTALL_ID_MESSAGE,
    }
  }
  if (!apiKey) {
    return {
      state: 'disabled',
      reason: 'missing_api_key',
      message: KLAVIS_MISSING_API_KEY_MESSAGE,
    }
  }
  return null
}

export interface KlavisApiKeyStatus {
  configured: boolean
  source: KlavisApiKeySource | null
  status: KlavisProxyStatus
}

export interface KlavisServiceDeps {
  browserosId?: string | null
  /** The user's own Klavis API key; connectors stay off without one. */
  apiKey?: string | null
  /** Where the user's key is saved; required for the Settings routes. */
  apiKeyStore?: KlavisApiKeyStore
  /** Builds the API client for a key; tests inject a fake. */
  createClient?: (apiKey: string) => KlavisClient
  client?: KlavisClient
  cache?: KlavisStrataCache
  connect?: (
    deps: ConnectKlavisStrataSessionDeps,
  ) => Promise<KlavisSessionHandle>
  retryDelaysMs?: readonly number[]
}

/** Owns Klavis catalog, auth, Strata lifecycle, cache, and tool exposure. */
export class KlavisService {
  private readonly browserosId?: string
  private readonly apiKeyStore?: KlavisApiKeyStore
  private readonly createClient: (apiKey: string) => KlavisClient
  private client: KlavisClient | null
  private readonly cache: KlavisStrataCache
  private readonly connect: (
    deps: ConnectKlavisStrataSessionDeps,
  ) => Promise<KlavisSessionHandle>
  private readonly retryDelaysMs: readonly number[]
  private retryTimer: ReturnType<typeof setTimeout> | undefined
  private session: KlavisSessionHandle | null = null
  private stopped = false
  private status: KlavisProxyStatus

  constructor(deps: KlavisServiceDeps) {
    this.browserosId = deps.browserosId ?? undefined
    this.apiKeyStore = deps.apiKeyStore
    this.createClient =
      deps.createClient ?? ((apiKey) => new KlavisClient({ apiKey }))
    this.client =
      deps.client ?? (deps.apiKey ? this.createClient(deps.apiKey) : null)
    this.cache = deps.cache ?? new KlavisStrataCache()
    this.connect = deps.connect ?? connectKlavisStrataSession
    this.retryDelaysMs = deps.retryDelaysMs ?? KLAVIS_PROXY_RETRY_BACKOFF_MS
    this.status = this.idleStatus()
  }

  private idleStatus(): KlavisProxyStatus {
    return (
      disabledStatus(this.browserosId, this.client ? 'set' : undefined) ?? {
        state: 'stopped',
      }
    )
  }

  /** True once both the installation ID and a Klavis API key are present. */
  isConfigured(): boolean {
    return (
      disabledStatus(this.browserosId, this.client ? 'set' : undefined) === null
    )
  }

  /**
   * Switches to a new Klavis API key (or none) and reconnects. Called when the
   * user saves or removes their key in Settings.
   */
  async setApiKey(apiKey: string | null): Promise<void> {
    await this.stop()
    this.client = apiKey ? this.createClient(apiKey) : null
    if (this.browserosId) this.cache.invalidate(this.browserosId)
    this.status = this.idleStatus()
    this.start()
  }

  /** Loads the key from the environment or Settings and (re)connects. */
  async reloadApiKey(): Promise<void> {
    const active = await this.apiKeyStore?.read()
    await this.setApiKey(active?.key ?? null)
  }

  /** Whether a key is set and where it came from; never returns the key. */
  async getApiKeyStatus(): Promise<KlavisApiKeyStatus> {
    const active = await this.apiKeyStore?.read()
    return {
      configured: Boolean(active),
      source: active?.source ?? null,
      status: this.getProxyStatus(),
    }
  }

  /** Saves the user's key in Settings and reconnects with it. */
  async saveApiKey(apiKey: string): Promise<KlavisApiKeyStatus> {
    if (!this.apiKeyStore) {
      throw new Error('Klavis API key storage is unavailable.')
    }
    await this.apiKeyStore.save(apiKey)
    await this.reloadApiKey()
    return this.getApiKeyStatus()
  }

  /** Removes the saved key; an environment key, if any, stays in effect. */
  async clearApiKey(): Promise<KlavisApiKeyStatus> {
    await this.apiKeyStore?.clear()
    await this.reloadApiKey()
    return this.getApiKeyStatus()
  }

  /** Starts the background Strata session without blocking route startup. */
  start(): void {
    if (!this.isConfigured() || this.status.state === 'disabled') {
      return
    }
    if (
      this.status.state === 'connecting' ||
      this.status.state === 'retrying' ||
      this.status.state === 'ready'
    ) {
      return
    }

    this.stopped = false
    this.status = { state: 'connecting' }
    void this.attemptConnect(0)
  }

  /** Stops retry timers and closes the active Strata MCP session. */
  async stop(): Promise<void> {
    this.stopped = true
    if (this.retryTimer) {
      clearTimeout(this.retryTimer)
      this.retryTimer = undefined
    }
    const session = this.session
    this.session = null
    this.status = this.idleStatus()
    await session?.close().catch((error) => {
      logger.warn('Failed to close Klavis proxy transport', {
        error: error instanceof Error ? error.message : String(error),
      })
    })
  }

  getProxyStatus(): KlavisProxyStatus {
    return this.status
  }

  listAvailableConnectors() {
    return getConnectorCatalog()
  }

  async getUserIntegrations(): Promise<UserIntegration[]> {
    const { browserosId, client } = this.requireConfigured()
    return client.getUserIntegrations(browserosId)
  }

  async getConnectorInventory(
    scope?: ConnectorToolScope,
  ): Promise<ConnectorInventory> {
    const integrations = this.isConfigured()
      ? await this.getUserIntegrations()
      : []
    return buildConnectorInventory({
      available: this.listAvailableConnectors(),
      integrations,
      proxy: this.getProxyStatus(),
      scope,
    })
  }

  async createConnectionIntent(
    serverName: string,
  ): Promise<ConnectorConnectionIntent> {
    const [intent] = await this.createConnectionIntents([serverName])
    if (!intent) {
      throw new Error(`Invalid server: ${serverName}`)
    }
    const { browserosId } = this.requireConfigured()
    this.cache.invalidate(browserosId)
    return intent
  }

  async createConnectionIntents(
    serverNames: readonly string[],
  ): Promise<ConnectorConnectionIntent[]> {
    const { browserosId, client } = this.requireConfigured()
    for (const serverName of serverNames) {
      this.requireSupportedConnector(serverName)
    }
    const result = await client.createStrata(browserosId, [...serverNames])
    return serverNames.map((serverName) => ({
      serverName,
      strataId: result.strataId,
      addedServers: result.addedServers,
      oauthUrl: getAuthUrlForServer(result.oauthUrls, serverName),
      apiKeyUrl: getAuthUrlForServer(result.apiKeyUrls, serverName),
    }))
  }

  async submitApiKey(input: SubmitApiKeyInput): Promise<void> {
    const { browserosId, client } = this.requireConfigured()
    this.requireSupportedConnector(input.serverName)
    await client.submitApiKey(input.apiKeyUrl, input.apiKey)
    this.cache.invalidate(browserosId)
  }

  async removeConnector(serverName: string): Promise<void> {
    const { browserosId, client } = this.requireConfigured()
    this.requireSupportedConnector(serverName)
    const strata = await client.createStrata(browserosId, [serverName])
    await client.deleteServersFromStrata(strata.strataId, [serverName])
    this.cache.invalidate(browserosId)
  }

  buildAiSdkToolSet(scope: ConnectorToolScope = {}): ToolSet {
    if (!this.isConfigured()) {
      return {}
    }
    return buildKlavisToolSet(this.toolAdapterDeps(scope))
  }

  registerMcpTools(
    server: McpServer,
    scope: ConnectorToolScope = {},
    options: KlavisMcpRegistrationOptions = {},
  ): void {
    if (!this.isConfigured()) {
      logger.debug('Skipping Klavis MCP tools registration', {
        reason: this.status.state === 'disabled' ? this.status.reason : null,
        selectedServers: selectedServerNames(scope),
      })
      return
    }
    logger.debug('Registering Klavis MCP tools', {
      proxyState: this.status.state,
      selectedServers: selectedServerNames(scope),
      sessionToolCount: this.session?.tools.length ?? 0,
    })
    registerKlavisTools(server, this.toolAdapterDeps(scope), options)
  }

  private async attemptConnect(attemptIndex: number): Promise<void> {
    if (this.stopped || !this.browserosId || !this.client) {
      return
    }

    try {
      const session = await this.connect({
        client: this.client,
        cache: this.cache,
        browserosId: this.browserosId,
        servers: getConnectorServerNames(),
      })
      if (this.stopped) {
        await session.close().catch((error) => {
          logger.warn('Failed to close Klavis proxy transport after stop', {
            error: error instanceof Error ? error.message : String(error),
          })
        })
        return
      }

      this.session = session
      this.status = { state: 'ready', toolCount: session.tools.length }
      logger.info('Klavis proxy connected', {
        attempt: attemptIndex + 1,
        toolCount: session.tools.length,
      })
    } catch (error) {
      if (this.stopped) {
        return
      }

      const msg = error instanceof Error ? error.message : String(error)
      if (attemptIndex < this.retryDelaysMs.length) {
        const delay = this.retryDelaysMs[attemptIndex]
        this.status = {
          state: 'retrying',
          attempt: attemptIndex + 1,
          nextRetryMs: delay,
          error: msg,
        }
        logger.info('Retrying Klavis proxy connection', {
          attempt: attemptIndex + 1,
          nextRetryMs: delay,
          error: msg,
        })
        this.retryTimer = setTimeout(() => {
          this.retryTimer = undefined
          if (!this.stopped) {
            this.status = { state: 'connecting' }
          }
          void this.attemptConnect(attemptIndex + 1)
        }, delay)
        return
      }

      this.status = { state: 'unavailable', error: msg }
      logger.warn(
        'Klavis proxy connection failed after all retries, MCP will serve browser tools only',
        { attempts: attemptIndex + 1, error: msg },
      )
    }
  }

  private toolAdapterDeps(scope: ConnectorToolScope) {
    return {
      catalog: this.listAvailableConnectors(),
      proxyStatus: this.getProxyStatus(),
      session: this.status.state === 'ready' ? this.session : null,
      scope,
      createConnectionIntent: (serverName: string) =>
        this.createConnectionIntent(serverName),
      getConnectorInventory: (inputScope?: ConnectorToolScope) =>
        this.getConnectorInventory(inputScope),
      getUserIntegrations: () => this.getUserIntegrations(),
    }
  }

  private requireConfigured(): { browserosId: string; client: KlavisClient } {
    const disabled = disabledStatus(
      this.browserosId,
      this.client ? 'set' : undefined,
    )
    if (disabled) {
      throw new KlavisNotConfiguredError(disabled.reason, disabled.message)
    }
    return {
      browserosId: this.browserosId as string,
      client: this.client as KlavisClient,
    }
  }

  private requireSupportedConnector(serverName: string): void {
    if (!isSupportedConnector(serverName)) {
      throw new Error(`Invalid server: ${serverName}`)
    }
  }
}

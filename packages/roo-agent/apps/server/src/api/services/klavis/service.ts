/**
 * @license
 * Copyright 2025 BrowserOS
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import type { McpServer } from '@modelcontextprotocol/server'
import { KLAVIS_PROXY_RETRY_BACKOFF_MS } from '@roo/shared/constants/timeouts'
import type { ToolSet } from 'ai'
import { logger } from '../../../lib/logger'
import { SlowAppCalls } from '../../../lib/slow-app-calls'
import type { KlavisApiKeySource, KlavisApiKeyStore } from './api-key-store'
import {
  getConnectorCatalog,
  getConnectorServerNames,
  isSupportedConnector,
} from './catalog'
import { KlavisClient } from './client'
import {
  type ConnectedAppsStore,
  MemoryConnectedAppsStore,
} from './connected-apps-store'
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

const MISSING_INSTALL_ID_MESSAGE =
  'App connectors are unavailable because this installation has no ID yet.'

function disabledStatus(
  rooId: string | undefined,
): Extract<KlavisProxyStatus, { state: 'disabled' }> | null {
  if (!rooId) {
    return {
      state: 'disabled',
      reason: 'missing_install_id',
      message: MISSING_INSTALL_ID_MESSAGE,
    }
  }
  return null
}

export interface KlavisApiKeyStatus {
  configured: boolean
  source: KlavisApiKeySource | null
  /** 'own-key' with the user's Klavis key, 'built-in' through the relay. */
  connection: 'own-key' | 'built-in'
  status: KlavisProxyStatus
}

export interface KlavisServiceDeps {
  rooId?: string | null
  /** The user's own Klavis API key; without one the built-in relay is used. */
  apiKey?: string | null
  /** Where the user's key is saved; required for the Settings routes. */
  apiKeyStore?: KlavisApiKeyStore
  /**
   * The apps the user has connected. A launch opens the Klavis session only
   * when this lists at least one app; defaults to an in-memory list.
   */
  connectedAppsStore?: ConnectedAppsStore
  /** Builds the API client for a key (null: the relay); tests inject a fake. */
  createClient?: (apiKey: string | null) => KlavisClient
  client?: KlavisClient
  cache?: KlavisStrataCache
  connect?: (
    deps: ConnectKlavisStrataSessionDeps,
  ) => Promise<KlavisSessionHandle>
  retryDelaysMs?: readonly number[]
}

/**
 * Owns Klavis catalog, auth, Strata lifecycle, cache, and tool exposure.
 *
 * Nothing here contacts Klavis or the relay until the user uses built-in
 * apps: a launch connects only when a connected app is remembered, and
 * otherwise the session starts when the user adds an app or opens Connect
 * apps (see activate()). Listing the catalog never calls out.
 */
export class KlavisService {
  private readonly rooId?: string
  private readonly apiKeyStore?: KlavisApiKeyStore
  private readonly connectedApps: ConnectedAppsStore
  /** True once the user uses built-in apps (or has connected ones). */
  private active = false
  private readonly createClient: (apiKey: string | null) => KlavisClient
  private client: KlavisClient
  private readonly cache: KlavisStrataCache
  private readonly connect: (
    deps: ConnectKlavisStrataSessionDeps,
  ) => Promise<KlavisSessionHandle>
  private readonly retryDelaysMs: readonly number[]
  /** Outlives a session: a call lost with it must not be started again. */
  private readonly slowCalls = new SlowAppCalls()
  private retryTimer: ReturnType<typeof setTimeout> | undefined
  private session: KlavisSessionHandle | null = null
  private stopped = false
  /** Each connection attempt belongs to one start; an older one must not win. */
  private generation = 0
  private status: KlavisProxyStatus
  private readonly toolChangeListeners = new Set<() => void>()

  constructor(deps: KlavisServiceDeps) {
    this.rooId = deps.rooId ?? undefined
    this.apiKeyStore = deps.apiKeyStore
    this.connectedApps =
      deps.connectedAppsStore ?? new MemoryConnectedAppsStore()
    this.createClient =
      deps.createClient ?? ((apiKey) => new KlavisClient({ apiKey }))
    this.client = deps.client ?? this.createClient(deps.apiKey ?? null)
    this.cache = deps.cache ?? new KlavisStrataCache()
    this.connect = deps.connect ?? connectKlavisStrataSession
    this.retryDelaysMs = deps.retryDelaysMs ?? KLAVIS_PROXY_RETRY_BACKOFF_MS
    this.status = this.idleStatus()
  }

  private idleStatus(): KlavisProxyStatus {
    return (
      disabledStatus(this.rooId) ?? {
        state: 'stopped',
      }
    )
  }

  /** True once the installation ID is known; a Klavis key is optional. */
  isConfigured(): boolean {
    return disabledStatus(this.rooId) === null
  }

  /**
   * Switches to a new Klavis API key (or none). Reconnects only when the user
   * has connected apps or already used Connect apps; otherwise nothing is
   * contacted. Called at launch and when the user saves or removes their key.
   */
  async setApiKey(apiKey: string | null): Promise<void> {
    await this.stop()
    this.client = this.createClient(apiKey)
    if (this.rooId) this.cache.invalidate(this.rooId)
    this.status = this.idleStatus()
    if (this.active || (await this.readConnectedApps()).length > 0) {
      this.start()
    }
  }

  /** True when the user has connected apps or is using Connect apps. */
  isActive(): boolean {
    return this.active
  }

  /** Registers for changes to the tools Klavis exposes to MCP clients. */
  onToolsChanged(listener: () => void): () => void {
    this.toolChangeListeners.add(listener)
    return () => {
      this.toolChangeListeners.delete(listener)
    }
  }

  private notifyToolsChanged(): void {
    for (const listener of this.toolChangeListeners) {
      try {
        listener()
      } catch {}
    }
  }

  /**
   * Marks built-in apps as in use and starts the session. Called when the
   * user opens Connect apps with apps to refresh, adds an app or submits an
   * app key.
   */
  activate(): void {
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
      connection: active ? 'own-key' : 'built-in',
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
    const wasActive = this.active
    this.active = true
    if (!wasActive) this.notifyToolsChanged()
    if (
      this.status.state === 'connecting' ||
      this.status.state === 'retrying' ||
      this.status.state === 'ready'
    ) {
      return
    }

    this.stopped = false
    this.generation += 1
    const generation = this.generation
    this.status = { state: 'connecting' }
    void this.attemptConnect(0, generation)
  }

  /** Stops retry timers and closes the active Strata MCP session. */
  async stop(): Promise<void> {
    this.stopped = true
    this.generation += 1
    if (this.retryTimer) {
      clearTimeout(this.retryTimer)
      this.retryTimer = undefined
    }
    const session = this.session
    const hadTools = session !== null || this.status.state === 'ready'
    this.session = null
    this.status = this.idleStatus()
    await session?.close().catch((error) => {
      logger.warn('Failed to close Klavis proxy transport', {
        error: error instanceof Error ? error.message : String(error),
      })
    })
    if (hadTools) this.notifyToolsChanged()
  }

  getProxyStatus(): KlavisProxyStatus {
    return this.status
  }

  listAvailableConnectors() {
    return getConnectorCatalog()
  }

  /**
   * The user's integrations. Until built-in apps are in use this answers
   * from nothing (an empty list) instead of contacting Klavis or the relay.
   */
  async getUserIntegrations(): Promise<UserIntegration[]> {
    const { rooId, client } = this.requireConfigured()
    if (!this.active) return []
    const before = await this.readConnectedApps()
    const integrations = await client.getUserIntegrations(rooId)
    const connected = integrations
      .filter((integration) => integration.isAuthenticated)
      .map((integration) => integration.name)
    // The answer can be older than an app added or removed meanwhile.
    await this.updateConnectedApps((now) => [
      ...connected.filter(
        (name) => now.includes(name) || !before.includes(name),
      ),
      ...now.filter((name) => !before.includes(name)),
    ])
    // A good answer means the service is back after a failed connection.
    this.restartIfUnavailable()
    return integrations
  }

  /**
   * Starts another connection attempt after an outage stopped retrying, so
   * the next MCP list, chat build or app check brings the tools back.
   */
  private restartIfUnavailable(): void {
    if (this.active && this.status.state === 'unavailable') this.start()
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
    const { rooId } = this.requireConfigured()
    this.cache.invalidate(rooId)
    return intent
  }

  async createConnectionIntents(
    serverNames: readonly string[],
  ): Promise<ConnectorConnectionIntent[]> {
    const { rooId, client } = this.requireConfigured()
    for (const serverName of serverNames) {
      this.requireSupportedConnector(serverName)
    }
    // Adding an app is using built-in apps: open the session for its tools.
    this.start()
    const result = await client.createStrata(rooId, [...serverNames])
    return serverNames.map((serverName) => ({
      serverName,
      strataId: result.strataId,
      addedServers: result.addedServers,
      oauthUrl: getAuthUrlForServer(result.oauthUrls, serverName),
      apiKeyUrl: getAuthUrlForServer(result.apiKeyUrls, serverName),
    }))
  }

  async submitApiKey(input: SubmitApiKeyInput): Promise<void> {
    const { rooId, client } = this.requireConfigured()
    this.requireSupportedConnector(input.serverName)
    await client.submitApiKey(input.apiKeyUrl, input.apiKey)
    this.cache.invalidate(rooId)
    await this.updateConnectedApps((names) => [...names, input.serverName])
    this.start()
  }

  async removeConnector(serverName: string): Promise<void> {
    const { rooId, client } = this.requireConfigured()
    this.requireSupportedConnector(serverName)
    const strata = await client.createStrata(rooId, [serverName])
    await client.deleteServersFromStrata(strata.strataId, [serverName])
    this.cache.invalidate(rooId)
    await this.updateConnectedApps((names) =>
      names.filter((name) => name !== serverName),
    )
  }

  /** Empty until built-in apps are in use, so listing tools never calls out. */
  buildAiSdkToolSet(scope: ConnectorToolScope = {}): ToolSet {
    const toolSet =
      !this.isConfigured() || !this.active
        ? {}
        : buildKlavisToolSet(this.toolAdapterDeps(scope))
    this.restartIfUnavailable()
    return toolSet
  }

  registerMcpTools(
    server: McpServer,
    scope: ConnectorToolScope = {},
    options: KlavisMcpRegistrationOptions = {},
  ): void {
    if (!this.isConfigured() || !this.active) {
      logger.debug('Skipping Klavis MCP tools registration', {
        reason:
          this.status.state === 'disabled' ? this.status.reason : 'not_in_use',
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
    this.restartIfUnavailable()
  }

  private async attemptConnect(
    attemptIndex: number,
    generation: number,
  ): Promise<void> {
    const isCurrent = () =>
      !this.stopped && Boolean(this.rooId) && generation === this.generation
    if (!isCurrent()) {
      return
    }

    try {
      const session = await this.connect({
        client: this.client,
        cache: this.cache,
        rooId: this.rooId as string,
        servers: getConnectorServerNames(),
      })
      if (!isCurrent()) {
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
      this.notifyToolsChanged()
    } catch (error) {
      if (!isCurrent()) {
        return
      }

      const msg = error instanceof Error ? error.message : String(error)
      const isAuthFailure = /\bKlavis error: (401|403)\b/.test(msg)
      if (attemptIndex < this.retryDelaysMs.length && !isAuthFailure) {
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
          if (!isCurrent()) return
          this.status = { state: 'connecting' }
          void this.attemptConnect(attemptIndex + 1, generation)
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

  private async readConnectedApps(): Promise<string[]> {
    return this.connectedApps.read().catch((error) => {
      logger.warn('Could not read connected apps', {
        error: error instanceof Error ? error.message : String(error),
      })
      return []
    })
  }

  private async updateConnectedApps(
    edit: (serverNames: string[]) => string[],
  ): Promise<void> {
    await this.connectedApps.update(edit).catch((error) => {
      logger.warn('Could not save connected apps', {
        error: error instanceof Error ? error.message : String(error),
      })
    })
  }

  private toolAdapterDeps(scope: ConnectorToolScope) {
    return {
      catalog: this.listAvailableConnectors(),
      proxyStatus: this.getProxyStatus(),
      session: this.status.state === 'ready' ? this.session : null,
      slowCalls: this.slowCalls,
      scope,
      createConnectionIntent: (serverName: string) =>
        this.createConnectionIntent(serverName),
      getConnectorInventory: (inputScope?: ConnectorToolScope) =>
        this.getConnectorInventory(inputScope),
      getUserIntegrations: () => this.getUserIntegrations(),
    }
  }

  private requireConfigured(): { rooId: string; client: KlavisClient } {
    const disabled = disabledStatus(this.rooId)
    if (disabled) {
      throw new KlavisNotConfiguredError(disabled.reason, disabled.message)
    }
    return { rooId: this.rooId as string, client: this.client }
  }

  private requireSupportedConnector(serverName: string): void {
    if (!isSupportedConnector(serverName)) {
      throw new Error(`Invalid server: ${serverName}`)
    }
  }
}

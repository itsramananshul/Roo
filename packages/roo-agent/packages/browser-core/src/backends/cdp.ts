import {
  createProtocolApi,
  type RawOn,
  type RawSend,
} from '@roo/cdp-protocol/create-api'
import type { ProtocolApi } from '@roo/cdp-protocol/protocol-api'
import { EXIT_CODES } from '@roo/shared/constants/exit-codes'
import { CDP_LIMITS } from '@roo/shared/constants/limits'
import { TIMEOUTS } from '@roo/shared/constants/timeouts'
import { actingForNobody, currentActor } from '../core/actor'
import type { AgentCommand } from '../core/connection'
import { logger } from '../logger'
import type { CdpTarget, CdpBackend as ICdpBackend } from './types'

interface PendingRequest {
  method: string
  sessionId?: string
  resolve: (value: unknown) => void
  reject: (reason: Error) => void
  /** Absent for page work that may legitimately run long (see awaitsPageWork). */
  timer?: ReturnType<typeof setTimeout>
}

/**
 * Keeps the browser reporting downloads whatever a caller asks for: an agent's
 * script can send any command, and a download nobody hears about could not
 * be checked for being harmful.
 */
function withDownloadEvents(
  params: Record<string, unknown> | string,
): Record<string, unknown> {
  return {
    ...(typeof params === 'string' ? JSON.parse(params) : params),
    eventsEnabled: true,
  }
}

/**
 * Runtime.evaluate / callFunctionOn with awaitPromise wait for a promise the
 * page (or the agent's own script) controls: a fetch, an export, a long
 * computation. Cutting those off at CDP_REQUEST_TIMEOUT would end user work,
 * so they wait until they settle, the tool is stopped, or the connection
 * drops (which rejects every pending request). All other commands keep the
 * request timeout as a protocol bound against a lost reply.
 */
function awaitsPageWork(params: Record<string, unknown> | string): boolean {
  return typeof params === 'string'
    ? /"awaitPromise"\s*:\s*true/.test(params)
    : params.awaitPromise === true
}

/** Navigations bring a crashed or sleeping tab back with a new renderer. */
const RENDERER_STARTING_METHODS = new Set([
  'Page.reload',
  'Page.navigate',
  'Page.navigateToHistoryEntry',
])

/**
 * Commands a crashed tab still answers: they go to the browser, not to the
 * dead renderer. A tab the browser put to sleep has no renderer either, and is
 * reported as crashed to a session that attaches to it.
 */
const CRASH_RECOVERY_METHODS = new Set([
  ...RENDERER_STARTING_METHODS,
  'Page.getNavigationHistory',
  'Page.close',
  'Page.bringToFront',
  'Page.stopLoading',
  'Inspector.enable',
  'Inspector.disable',
])

/**
 * A tab that closes, is discarded or crashes never answers the commands that
 * were waiting on it (Chromium drops them), and a crashed tab never answers new
 * ones. Requests without a timeout (awaitsPageWork) would wait forever, so
 * they fail with this instead, as soon as the browser reports it.
 */
export class PageGoneError extends Error {
  constructor(
    readonly reason: 'closed' | 'crashed',
    method: string,
  ) {
    super(
      reason === 'closed'
        ? `Target closed: the tab was closed or detached while ${method} was waiting on it.`
        : `Page crashed: the tab's renderer is gone (often out of memory), so it cannot answer ${method}. Reload it (navigate action="reload") or close it; its page state is lost.`,
    )
    this.name = 'PageGoneError'
  }
}

interface CdpVersion {
  webSocketDebuggerUrl: string
}

const LOOPBACK_DISCOVERY_HOSTS = ['127.0.0.1', 'localhost', '[::1]'] as const
type LoopbackDiscoveryHost = (typeof LOOPBACK_DISCOVERY_HOSTS)[number]

export interface CdpBackendConfig {
  port: number
  exitOnReconnectFailure?: boolean
}

// biome-ignore lint/correctness/noUnusedVariables: declaration merging adds ProtocolApi properties to the class
interface CdpBackend extends ProtocolApi {}
// biome-ignore lint/suspicious/noUnsafeDeclarationMerging: intentional — Object.assign fills these at runtime
class CdpBackend implements ICdpBackend {
  private port: number
  private exitOnReconnectFailure: boolean
  private ws: WebSocket | null = null
  private messageId = 0
  private pending = new Map<number, PendingRequest>()
  private connected = false
  private epoch = 0
  private currentBrowserId: string | undefined
  private disconnecting = false
  private reconnecting = false
  private reconnectRequested = false
  private eventHandlers = new Map<string, ((params: unknown) => void)[]>()
  private sessionEventHandlers = new Map<
    string,
    ((params: unknown, sessionId: string) => void)[]
  >()
  private sessionCache = new Map<string, ProtocolApi>()
  /** Sessions whose renderer crashed and has not been reloaded since. */
  private crashedSessions = new Set<string>()
  private keepaliveTimer: ReturnType<typeof setInterval> | null = null
  private preferredDiscoveryHost: LoopbackDiscoveryHost | null = null
  private commandWatcher:
    | ((command: AgentCommand) => Promise<void> | undefined)
    | undefined

  constructor(config: CdpBackendConfig) {
    this.port = config.port
    this.exitOnReconnectFailure = config.exitOnReconnectFailure ?? true

    const rawSend: RawSend = (method, params) => this.rawSend(method, params)
    const rawOn: RawOn = (event, handler) => this.rawOn(event, handler)
    Object.assign(this, createProtocolApi(rawSend, rawOn))
  }

  async connect(): Promise<void> {
    const maxRetries = CDP_LIMITS.CONNECT_MAX_RETRIES
    const retryDelay = TIMEOUTS.CDP_CONNECT_RETRY_DELAY

    for (let attempt = 1; attempt <= maxRetries; attempt++) {
      try {
        await this.attemptConnect()
        this.startKeepalive()
        return
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error)
        if (attempt < maxRetries) {
          logger.warn(
            `CDP connection attempt ${attempt}/${maxRetries} failed: ${msg}. Retrying in ${retryDelay}ms...`,
          )
          await Bun.sleep(retryDelay)
        } else {
          throw new Error(
            `CDP connection failed after ${maxRetries} attempts: ${msg}`,
          )
        }
      }
    }
  }

  private async attemptConnect(): Promise<void> {
    const { host, version } = await this.discoverVersion()
    const wsUrl = this.resolveWebSocketUrl(version.webSocketDebuggerUrl, host)
    // The browser makes up this part of its address when it starts.
    this.currentBrowserId = wsUrl.match(
      /\/devtools\/browser\/([\da-f-]{36})$/i,
    )?.[1]

    return new Promise<void>((resolve, reject) => {
      let opened = false
      let settled = false
      const ws = new WebSocket(wsUrl)
      const connectTimeout = setTimeout(() => {
        if (settled) return
        settled = true
        try {
          ws.close()
        } catch {
          // Ignore close errors from half-open sockets
        }
        reject(
          new Error(
            `CDP WebSocket connect timeout after ${TIMEOUTS.CDP_CONNECT}ms`,
          ),
        )
      }, TIMEOUTS.CDP_CONNECT)

      ws.onopen = () => {
        if (settled) return
        settled = true
        clearTimeout(connectTimeout)
        opened = true
        this.ws = ws
        this.connected = true
        this.epoch += 1
        this.disconnecting = false
        resolve()
      }

      ws.onerror = (event) => {
        if (!opened && !settled) {
          settled = true
          clearTimeout(connectTimeout)
          reject(new Error(`CDP WebSocket error: ${event}`))
        }
      }

      ws.onclose = () => {
        clearTimeout(connectTimeout)
        // Guard against stale onclose from a replaced socket
        if (this.ws !== ws) return
        this.connected = false
        this.ws = null
        if (opened) this.handleUnexpectedClose()
      }

      ws.onmessage = (event) => {
        // The socket may have been opened during an agent's call.
        actingForNobody(() => this.handleMessage(event.data as string))
      }
    })
  }

  private getDiscoveryHosts(): LoopbackDiscoveryHost[] {
    if (!this.preferredDiscoveryHost) {
      return [...LOOPBACK_DISCOVERY_HOSTS]
    }
    return [
      this.preferredDiscoveryHost,
      ...LOOPBACK_DISCOVERY_HOSTS.filter(
        (host) => host !== this.preferredDiscoveryHost,
      ),
    ]
  }

  private async discoverVersion(): Promise<{
    host: LoopbackDiscoveryHost
    version: CdpVersion
  }> {
    const failures: string[] = []

    for (const host of this.getDiscoveryHosts()) {
      try {
        const version = await this.fetchVersionFromHost(host)
        this.preferredDiscoveryHost = host
        return { host, version }
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error)
        failures.push(`${host}: ${msg}`)
        logger.debug(`CDP discovery failed via ${host}: ${msg}`)
      }
    }

    throw new Error(
      `CDP /json/version failed on all loopback hosts (${failures.join('; ')})`,
    )
  }

  private async fetchVersionFromHost(
    host: LoopbackDiscoveryHost,
  ): Promise<CdpVersion> {
    const response = await fetch(`http://${host}:${this.port}/json/version`, {
      signal: AbortSignal.timeout(TIMEOUTS.CDP_CONNECT),
    })
    if (!response.ok) {
      throw new Error(
        `CDP /json/version failed with HTTP ${response.status}: ${response.statusText}`,
      )
    }

    const version = (await response.json()) as Partial<CdpVersion>
    if (typeof version.webSocketDebuggerUrl !== 'string') {
      throw new Error('CDP /json/version missing webSocketDebuggerUrl')
    }

    return { webSocketDebuggerUrl: version.webSocketDebuggerUrl }
  }

  private resolveWebSocketUrl(
    wsUrl: string,
    host: LoopbackDiscoveryHost,
  ): string {
    try {
      const parsedUrl = new URL(wsUrl)
      parsedUrl.hostname = this.normalizeHost(host)
      return parsedUrl.toString()
    } catch {
      return wsUrl
    }
  }

  private normalizeHost(host: LoopbackDiscoveryHost): string {
    if (host === '[::1]') {
      return '::1'
    }
    return host
  }

  private startKeepalive(): void {
    this.stopKeepalive()

    const interval = TIMEOUTS.CDP_KEEPALIVE_INTERVAL
    const timeout = TIMEOUTS.CDP_KEEPALIVE_TIMEOUT

    this.keepaliveTimer = setInterval(async () => {
      if (!this.ws || !this.connected || this.disconnecting) return

      let timeoutId: ReturnType<typeof setTimeout> | undefined
      try {
        await Promise.race([
          this.rawSend('Browser.getVersion'),
          new Promise((_, reject) => {
            timeoutId = setTimeout(
              () => reject(new Error('CDP keepalive timeout')),
              timeout,
            )
          }),
        ])
        clearTimeout(timeoutId)
      } catch {
        clearTimeout(timeoutId)
        logger.warn('CDP keepalive failed, connection may be dead')
        this.handleDeadConnection()
      }
    }, interval)
  }

  private stopKeepalive(): void {
    if (this.keepaliveTimer) {
      clearInterval(this.keepaliveTimer)
      this.keepaliveTimer = null
    }
  }

  /**
   * Force-close a zombie WebSocket that stopped responding but never
   * fired onclose. This triggers the normal reconnection path.
   */
  private handleDeadConnection(): void {
    if (this.disconnecting || this.reconnecting) return

    this.stopKeepalive()

    if (this.ws) {
      try {
        this.ws.close()
      } catch {
        // Already dead, ignore
      }
      this.ws = null
    }
    this.connected = false
    this.handleUnexpectedClose()
  }

  private handleUnexpectedClose(): void {
    if (this.disconnecting) return

    this.stopKeepalive()
    this.rejectPendingRequests()

    // If a freshly opened socket closes before the previous reconnect loop
    // finishes, queue another reconnect instead of dropping into a dead state.
    if (this.reconnecting) {
      this.reconnectRequested = true
      logger.warn('CDP closed while reconnecting, queueing another reconnect')
      return
    }

    logger.error(
      'CDP WebSocket closed unexpectedly, attempting reconnection...',
    )
    this.reconnecting = true
    this.reconnectRequested = false
    this.reconnectLoop().finally(() => {
      this.reconnecting = false
    })
  }

  private async reconnectLoop(): Promise<void> {
    do {
      this.reconnectRequested = false
      const reconnected = await this.reconnectWithRetries()
      if (!reconnected) return
    } while (
      !this.disconnecting &&
      (this.reconnectRequested || !this.connected)
    )
  }

  private rejectPendingRequests(): void {
    const error = new Error('CDP connection lost')
    for (const request of this.pending.values()) {
      clearTimeout(request.timer)
      request.reject(error)
    }
    this.pending.clear()
    this.crashedSessions.clear()
  }

  /** Fails the requests waiting on a session that will never answer them. */
  private rejectSessionRequests(
    sessionId: string,
    reason: 'closed' | 'crashed',
  ): void {
    for (const [id, request] of this.pending) {
      if (request.sessionId !== sessionId) continue
      if (reason === 'crashed' && CRASH_RECOVERY_METHODS.has(request.method)) {
        continue
      }
      clearTimeout(request.timer)
      this.pending.delete(id)
      request.reject(new PageGoneError(reason, request.method))
    }
  }

  /** Tracks tabs going away or crashing; see PageGoneError. */
  private noteLifecycleEvent(
    method: string,
    params: unknown,
    sessionId: string | undefined,
  ): void {
    if (method === 'Target.detachedFromTarget') {
      const detached = (params as { sessionId?: string } | undefined)?.sessionId
      if (!detached) return
      this.crashedSessions.delete(detached)
      this.sessionCache.delete(detached)
      this.rejectSessionRequests(detached, 'closed')
    } else if (method === 'Inspector.targetCrashed' && sessionId) {
      const isStarting = [...this.pending.values()].some(
        (request) =>
          request.sessionId === sessionId &&
          RENDERER_STARTING_METHODS.has(request.method),
      )
      if (!isStarting) this.crashedSessions.add(sessionId)
      this.rejectSessionRequests(sessionId, 'crashed')
    } else if (method === 'Inspector.targetReloadedAfterCrash' && sessionId) {
      this.crashedSessions.delete(sessionId)
    }
  }

  private async reconnectWithRetries(): Promise<boolean> {
    const maxRetries = CDP_LIMITS.RECONNECT_MAX_RETRIES
    const delay = TIMEOUTS.CDP_RECONNECT_DELAY

    for (let attempt = 1; attempt <= maxRetries; attempt++) {
      if (this.disconnecting) return false

      try {
        logger.info(`CDP reconnection attempt ${attempt}/${maxRetries}...`)
        await Bun.sleep(delay)
        await this.attemptConnect()
        this.startKeepalive()
        logger.info('CDP reconnected successfully')
        return true
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error)
        logger.warn(
          `CDP reconnection attempt ${attempt}/${maxRetries} failed: ${msg}`,
        )
      }
    }

    if (this.exitOnReconnectFailure) {
      logger.error(
        `CDP reconnection failed after ${maxRetries} attempts, exiting for restart`,
      )
      process.exit(EXIT_CODES.GENERAL_ERROR)
    }
    logger.error(`CDP reconnection failed after ${maxRetries} attempts`)
    return false
  }

  async disconnect(): Promise<void> {
    this.disconnecting = true
    this.stopKeepalive()
    if (this.ws) {
      this.ws.close()
      this.ws = null
      this.connected = false
    }
    this.rejectPendingRequests()
  }

  isConnected(): boolean {
    return this.connected
  }

  connectionEpoch(): number {
    return this.epoch
  }

  browserId(): string | undefined {
    return this.currentBrowserId
  }

  session(sessionId: string): ProtocolApi {
    let cached = this.sessionCache.get(sessionId)
    if (!cached) {
      cached = createProtocolApi(
        (method, params) => this.rawSend(method, params, sessionId),
        (event, handler) => this.rawOn(event, handler),
      )
      this.sessionCache.set(sessionId, cached)
    }
    return cached
  }

  async getTargets(): Promise<CdpTarget[]> {
    const result = await this.Target.getTargets()

    return result.targetInfos.map((t) => ({
      id: t.targetId,
      type: t.type,
      title: t.title,
      url: t.url,
      tabId: t.tabId,
      windowId: t.windowId,
    }))
  }

  async rawSend(
    method: string,
    params?: Record<string, unknown>,
    sessionId?: string,
  ): Promise<unknown> {
    return this.sendRawMessage(method, params ?? {}, sessionId)
  }

  async rawSendJson(
    method: string,
    paramsJson: string,
    sessionId?: string,
  ): Promise<unknown> {
    JSON.parse(paramsJson)
    return this.sendRawMessage(method, paramsJson, sessionId)
  }

  watchAgentCommands(
    watcher: (command: AgentCommand) => Promise<void> | undefined,
  ): void {
    this.commandWatcher = watcher
  }

  private async sendRawMessage(
    method: string,
    requested: Record<string, unknown> | string,
    sessionId?: string,
  ): Promise<unknown> {
    const actor = currentActor()
    if (!actor || !this.commandWatcher) {
      return await this.transmit(method, requested, sessionId)
    }
    const answer = Promise.withResolvers<unknown>()
    // The sender gets the failure; a watcher need not handle it as well.
    answer.promise.catch(() => {})
    const ready = this.commandWatcher({
      actor,
      method,
      params: () =>
        typeof requested === 'string' ? JSON.parse(requested) : requested,
      sessionId,
      answer: answer.promise,
    })
    try {
      if (ready) await ready
      const result = await this.transmit(method, requested, sessionId)
      answer.resolve(result)
      return result
    } catch (error) {
      answer.reject(error)
      throw error
    }
  }

  private async transmit(
    method: string,
    requested: Record<string, unknown> | string,
    sessionId?: string,
  ): Promise<unknown> {
    const params =
      method === 'Browser.setDownloadBehavior'
        ? withDownloadEvents(requested)
        : requested
    if (!this.ws || !this.connected) {
      throw new Error('CDP not connected')
    }
    if (sessionId && this.crashedSessions.has(sessionId)) {
      if (!CRASH_RECOVERY_METHODS.has(method)) {
        throw new PageGoneError('crashed', method)
      }
      if (RENDERER_STARTING_METHODS.has(method)) {
        // The navigation brings up a new renderer; targetReloadedAfterCrash
        // confirms it, but page reads right after the reload may not wait.
        this.crashedSessions.delete(sessionId)
      }
    }

    const id = ++this.messageId
    const messageJson =
      typeof params === 'string'
        ? this.rawMessageJson(id, method, params, sessionId)
        : JSON.stringify({
            id,
            method,
            params,
            ...(sessionId && { sessionId }),
          })

    const ws = this.ws
    return new Promise<unknown>((resolve, reject) => {
      const timer = awaitsPageWork(params)
        ? undefined
        : setTimeout(() => {
            this.pending.delete(id)
            reject(new Error(`CDP request timeout: ${method} (id=${id})`))
          }, TIMEOUTS.CDP_REQUEST_TIMEOUT)

      this.pending.set(id, {
        method,
        ...(sessionId && { sessionId }),
        resolve,
        reject,
        timer,
      })

      try {
        ws.send(messageJson)
      } catch (err) {
        clearTimeout(timer)
        this.pending.delete(id)
        const msg = err instanceof Error ? err.message : String(err)
        reject(new Error(`CDP send failed: ${msg}`))

        // send() failure likely means the socket is dead
        this.handleDeadConnection()
      }
    })
  }

  private rawMessageJson(
    id: number,
    method: string,
    paramsJson: string,
    sessionId?: string,
  ): string {
    const fields = [
      `"id":${id}`,
      `"method":${JSON.stringify(method)}`,
      `"params":${paramsJson}`,
    ]
    if (sessionId) fields.push(`"sessionId":${JSON.stringify(sessionId)}`)
    return `{${fields.join(',')}}`
  }

  private rawOn(event: string, handler: (params: unknown) => void): () => void {
    if (!this.eventHandlers.has(event)) {
      this.eventHandlers.set(event, [])
    }
    const handlers = this.eventHandlers.get(event)
    if (handlers) {
      handlers.push(handler)
    }
    return () => {
      const list = this.eventHandlers.get(event)
      if (list) {
        const idx = list.indexOf(handler)
        if (idx !== -1) list.splice(idx, 1)
      }
    }
  }

  onSessionEvent(
    event: string,
    handler: (params: unknown, sessionId: string) => void,
  ): () => void {
    if (!this.sessionEventHandlers.has(event)) {
      this.sessionEventHandlers.set(event, [])
    }
    const handlers = this.sessionEventHandlers.get(event)
    if (handlers) {
      handlers.push(handler)
    }
    return () => {
      const list = this.sessionEventHandlers.get(event)
      if (list) {
        const idx = list.indexOf(handler)
        if (idx !== -1) list.splice(idx, 1)
      }
    }
  }

  private handleMessage(data: string): void {
    const message = JSON.parse(data) as {
      id?: number
      method?: string
      params?: unknown
      result?: unknown
      error?: { message: string; code: number }
      sessionId?: string
    }

    // Route responses to pending requests
    if (message.id !== undefined) {
      const pending = this.pending.get(message.id)
      if (pending) {
        clearTimeout(pending.timer)
        this.pending.delete(message.id)
        if (message.error) {
          pending.reject(new Error(`CDP error: ${message.error.message}`))
        } else {
          pending.resolve(message.result)
        }
      }
    } else if (message.method) {
      this.noteLifecycleEvent(message.method, message.params, message.sessionId)
      // Dispatch to global event handlers
      const handlers = this.eventHandlers.get(message.method)
      if (handlers) {
        for (const handler of handlers) {
          handler(message.params)
        }
      }

      // Dispatch to session-aware handlers when sessionId is present
      if (message.sessionId) {
        const sessionHandlers = this.sessionEventHandlers.get(message.method)
        if (sessionHandlers) {
          for (const handler of sessionHandlers) {
            handler(message.params, message.sessionId)
          }
        }
      }
    }
  }
}

export { CdpBackend }

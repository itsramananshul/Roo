import type { ProtocolApi } from '@roo/cdp-protocol/protocol-api'
import type { Actor } from './actor'

export type SessionId = string
export type FrameId = string

/** A command an agent is about to send to the browser. */
export interface AgentCommand {
  actor: Actor
  method: string
  params(): Record<string, unknown>
  sessionId?: SessionId
  /** Settles once the browser has answered. */
  answer: Promise<unknown>
}

/**
 * The CDP capability browser-core needs: the root ProtocolApi (custom Roo domains
 * included) plus the ability to address a per-target session. The concrete websocket client
 * lives in the host app and is injected, so browser-core never imports it (no dependency cycle).
 */
export interface CdpConnection extends ProtocolApi {
  session(sessionId: SessionId): ProtocolApi
  rawSend(
    method: string,
    params?: Record<string, unknown>,
    sessionId?: SessionId,
  ): Promise<unknown>
  rawSendJson(
    method: string,
    paramsJson: string,
    sessionId?: SessionId,
  ): Promise<unknown>
  isConnected(): boolean
  connectionEpoch(): number
  /**
   * Names this start of the browser: it is new each time the browser starts,
   * and the same for every connection until then. Undefined when unknown.
   */
  browserId?(): string | undefined
  /**
   * Event fan-out tagged with the emitting session id. `session(id).X.on()`
   * handlers are connection-global, so per-page state (dialogs, file choosers)
   * needs this to tell pages apart. Optional so lightweight fakes still fit.
   */
  onSessionEvent?(
    event: string,
    handler: (params: unknown, sessionId: SessionId) => void,
  ): () => void
  /**
   * Tells `watcher` of every command sent for an agent, however it is sent.
   * The command waits for the promise the watcher returns.
   */
  watchAgentCommands?(
    watcher: (command: AgentCommand) => Promise<void> | undefined,
  ): void
}

/** Internal/agent surfaces we never expose as pages. */
export const EXCLUDED_URL_PREFIXES: readonly string[] = [
  'chrome-extension://',
  'chrome-untrusted://',
  'chrome-search://',
  'devtools://',
]

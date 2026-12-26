/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { canConnectMcpServer } from './mcp-builder'

/** The longest a message waits for a check, once per server. */
const MESSAGE_WAIT_MS = 1_000
/** After a failure slower than this, messages no longer wait for the server. */
const QUICK_FAILURE_MS = 100
/** Rest for a server that passed a check and then failed in the rebuilt chat. */
const UNSTABLE_REST_MS = 5 * 60_000

interface ServerCheck {
  running?: Promise<void>
  connected: boolean
  slow: boolean
  restUntil: number
}

/**
 * Looks again, on each message, for the custom MCP servers one chat is missing.
 *
 * Only a full MCP connection counts: a server that asks for a sign-in or hangs
 * also answers a plain request, and rebuilding the chat for it gains nothing.
 * A server that fails quickly, such as one that is not running, is checked
 * before the message goes out. Any other is checked in the background, and the
 * next message uses the result.
 */
export class McpServerRetry {
  private readonly checks = new Map<string, ServerCheck>()

  constructor(private readonly canConnect = canConnectMcpServer) {}

  /** Checks the servers in `missing`; returns those that can be used now. */
  async findConnectable(missing: readonly string[]): Promise<string[]> {
    await Promise.all(
      missing.map(async (url) => {
        const check = this.start(url)
        if (!check.running || check.slow) return
        let timer: ReturnType<typeof setTimeout> | undefined
        await Promise.race([
          check.running,
          new Promise<void>((resolve) => {
            timer = setTimeout(() => {
              check.slow = true
              resolve()
            }, MESSAGE_WAIT_MS)
          }),
        ])
        clearTimeout(timer)
      }),
    )
    return missing.filter((url) => this.checks.get(url)?.connected)
  }

  /** Records which servers a rebuild of the chat still could not connect. */
  rebuilt(missing: readonly string[]): void {
    for (const [url, check] of this.checks) {
      if (!missing.includes(url)) {
        this.checks.delete(url)
      } else if (check.connected) {
        check.connected = false
        check.restUntil = Date.now() + UNSTABLE_REST_MS
      }
    }
  }

  private start(url: string): ServerCheck {
    const check = this.checks.get(url) ?? {
      connected: false,
      slow: false,
      restUntil: 0,
    }
    this.checks.set(url, check)
    if (check.running || check.connected || Date.now() < check.restUntil) {
      return check
    }
    const started = performance.now()
    check.running = this.canConnect(url)
      .catch(() => false)
      .then((connected) => {
        check.connected = connected
        check.slow = performance.now() - started > QUICK_FAILURE_MS
        check.running = undefined
      })
    return check
  }
}

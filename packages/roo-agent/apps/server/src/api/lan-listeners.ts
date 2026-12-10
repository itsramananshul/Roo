/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Network listeners for phone control.
 *
 * Roo's server listens on 127.0.0.1 only. Nothing but the paired phone needs
 * the local network, and listening on every interface makes Windows Firewall
 * ask the user about Roo on first run (and after every update that moves the
 * program). While phone control is on, the same app is also served on each
 * LAN IPv4 address at the same port, so the phone URLs stay
 * http://<lan-ip>:<port>/remote; turning it off closes those listeners.
 */

import { networkInterfaces } from 'node:os'
import { logger } from '../lib/logger'

export interface LanServer {
  stop(closeActiveConnections?: boolean): unknown
}

export interface LanListenerDeps {
  port: number
  /** Starts one listener on `hostname`; Bun.serve with the app's handlers. */
  listen: (hostname: string) => LanServer
  /** The machine's non-loopback IPv4s; injectable for tests. */
  lanAddresses?: () => string[]
}

export function defaultLanAddresses(): string[] {
  const addresses: string[] = []
  for (const entries of Object.values(networkInterfaces())) {
    for (const entry of entries ?? []) {
      if (entry.family !== 'IPv4' || entry.internal) continue
      // Link-local addresses cannot be reached reliably from a phone.
      if (entry.address.startsWith('169.254.')) continue
      addresses.push(entry.address)
    }
  }
  return addresses
}

export class LanListeners {
  private readonly servers = new Map<string, LanServer>()
  private readonly addresses: () => string[]

  constructor(private readonly deps: LanListenerDeps) {
    this.addresses = deps.lanAddresses ?? defaultLanAddresses
  }

  /** Listens on the current LAN addresses while enabled; closes them otherwise. */
  sync(enabled: boolean): void {
    const wanted = new Set(enabled ? this.addresses() : [])
    for (const [address, server] of this.servers) {
      if (wanted.has(address)) continue
      server.stop(true)
      this.servers.delete(address)
      logger.info('Phone control listener closed', { address })
    }
    for (const address of wanted) {
      if (this.servers.has(address)) continue
      try {
        this.servers.set(address, this.deps.listen(address))
        logger.info('Phone control listener started', {
          address,
          port: this.deps.port,
        })
      } catch (error) {
        logger.warn('Phone control could not listen on an address', {
          address,
          port: this.deps.port,
          error: error instanceof Error ? error.message : String(error),
        })
      }
    }
  }

  /** The addresses currently listened on. */
  listening(): string[] {
    return [...this.servers.keys()]
  }

  stop(): void {
    this.sync(false)
  }
}

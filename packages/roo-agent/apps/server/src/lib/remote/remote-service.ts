/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Pairing and authorization for phone control.
 *
 * The desktop asks for a short-lived code, the phone posts that code once and
 * receives a bearer token, and only the token's SHA-256 hash is stored. Pairing
 * is opt-in: while remote access is disabled, generate, claim and authenticate
 * all refuse, so a stale token cannot outlive the switch.
 */

import { createHash, randomBytes, randomInt } from 'node:crypto'
import { networkInterfaces } from 'node:os'
import type { RemoteDevice, RemoteSettings, RemoteStore } from './remote-store'
import { dbRemoteStore } from './remote-store'

export const PAIRING_TTL_MS = 5 * 60 * 1000

type EnabledListener = (enabled: boolean) => void
const enabledListeners = new Set<EnabledListener>()

/**
 * Calls `listener` with the switch's value whenever it is set or read, so the
 * server can open or close its network listeners. Returns an unsubscribe.
 */
export function onRemoteEnabled(listener: EnabledListener): () => void {
  enabledListeners.add(listener)
  return () => enabledListeners.delete(listener)
}

function notifyEnabled(enabled: boolean): void {
  for (const listener of enabledListeners) listener(enabled)
}

/**
 * A six-digit code is small enough to guess, so a code dies after this many
 * misses rather than staying live for its whole five-minute window.
 */
const MAX_PAIRING_ATTEMPTS = 10

export interface RemotePairingCode {
  code: string
  expiresAt: number
}

export interface RemoteStatus {
  enabled: boolean
  /** Every LAN base URL the phone can open, real networks first. */
  lanUrls: string[]
  devices: RemoteDevice[]
  pairing: RemotePairingCode | null
}

export interface PairedDevice {
  token: string
  device: RemoteDevice
}

export interface RemoteServiceDeps {
  store?: RemoteStore
  serverPort: number
  /** Injectable for tests; defaults to the machine's non-loopback IPv4s. */
  lanAddresses?: () => string[]
  now?: () => number
}

function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex')
}

/**
 * VPN and virtual machine adapters a phone on the same Wi-Fi cannot reach. A
 * Hyper-V switch bridged to the real network keeps the real card's MAC, so
 * "vEthernet" is matched by MAC and not by name.
 */
const VIRTUAL_ADAPTER_NAME =
  /zerotier|tailscale|wireguard|openvpn|nordlynx|hamachi|virtualbox|vmware|vmnet|docker|vpn/i
// No MAC (tunnels), Hyper-V and WSL, VirtualBox, VMware, OpenVPN TAP.
const VIRTUAL_ADAPTER_MAC =
  /^(00:00:00:00:00:00|00:15:5d|0a:00:27|00:50:56|00:ff)/i

/**
 * The machine's reachable IPv4s, real networks first: the pairing QR code
 * carries only the first one, and Windows may list virtual adapters before
 * Wi-Fi.
 */
export function lanAddressesFrom(
  interfaces: ReturnType<typeof networkInterfaces>,
): string[] {
  const real: string[] = []
  const virtual: string[] = []
  for (const [name, entries] of Object.entries(interfaces)) {
    for (const entry of entries ?? []) {
      if (entry.family !== 'IPv4' || entry.internal) continue
      // Link-local addresses cannot be reached reliably from a phone.
      if (entry.address.startsWith('169.254.')) continue
      const isVirtual =
        VIRTUAL_ADAPTER_NAME.test(name) || VIRTUAL_ADAPTER_MAC.test(entry.mac)
      ;(isVirtual ? virtual : real).push(entry.address)
    }
  }
  return [...real, ...virtual]
}

/**
 * Owns the pairing code, device tokens and the enabled switch. One instance is
 * created with the routes, so the code a user sees is the code that works.
 */
export class RemoteService {
  private readonly store: RemoteStore
  private readonly serverPort: number
  private readonly lanHosts: () => string[]
  private readonly now: () => number
  private pairing: RemotePairingCode | null = null
  private failedPairingAttempts = 0
  /** Aborts what each phone still has open, such as a running chat's stream. */
  private readonly openCalls = new Map<string, AbortController>()

  constructor(deps: RemoteServiceDeps) {
    this.store = deps.store ?? dbRemoteStore
    this.serverPort = deps.serverPort
    this.lanHosts =
      deps.lanAddresses ?? (() => lanAddressesFrom(networkInterfaces()))
    this.now = deps.now ?? Date.now
  }

  private lanUrls(): string[] {
    const hosts = this.lanHosts()
    return (hosts.length ? hosts : ['127.0.0.1']).map(
      (host) => `http://${host}:${this.serverPort}/remote`,
    )
  }

  /** The code currently on screen, if it has not expired. */
  currentPairing(): RemotePairingCode | null {
    if (this.pairing && this.now() >= this.pairing.expiresAt) {
      this.pairing = null
    }
    return this.pairing
  }

  async getStatus(): Promise<RemoteStatus> {
    const enabled = (await this.store.getSettings()).enabled
    // Re-checked on every read, so a network that changed since the switch
    // was turned on gets its listener when the user looks at the settings.
    notifyEnabled(enabled)
    return {
      enabled,
      lanUrls: this.lanUrls(),
      devices: await this.store.listDevices(),
      pairing: this.currentPairing(),
    }
  }

  async setEnabled(enabled: boolean): Promise<RemoteSettings> {
    const settings = await this.store.updateSettings({ enabled })
    // Disabling must also drop a code that was about to be scanned.
    if (!enabled) this.pairing = null
    notifyEnabled(settings.enabled)
    return settings
  }

  async createPairingCode(): Promise<RemotePairingCode> {
    const settings = await this.store.getSettings()
    if (!settings.enabled) {
      throw new Error('Remote access is disabled')
    }
    const pairing = {
      code: randomInt(0, 1_000_000).toString().padStart(6, '0'),
      expiresAt: this.now() + PAIRING_TTL_MS,
    }
    this.pairing = pairing
    this.failedPairingAttempts = 0
    return pairing
  }

  /**
   * Trades a shown code for a device token. The code is single-use and is
   * cleared only on success, so a typo does not cost a fresh scan.
   */
  async claimPairing(code: string, name: string): Promise<PairedDevice | null> {
    const settings = await this.store.getSettings()
    if (!settings.enabled) return null

    const pairing = this.currentPairing()
    if (!pairing || code.trim() !== pairing.code) {
      this.failedPairingAttempts += 1
      if (this.failedPairingAttempts >= MAX_PAIRING_ATTEMPTS) {
        this.pairing = null
        this.failedPairingAttempts = 0
      }
      return null
    }

    this.pairing = null
    this.failedPairingAttempts = 0
    const token = randomBytes(32).toString('hex')
    const device = await this.store.addDevice({
      id: crypto.randomUUID(),
      name: name.trim().slice(0, 80) || 'Phone',
      tokenHash: hashToken(token),
    })
    return { token, device }
  }

  /** Resolves the Authorization header to a live paired device. */
  async authenticate(
    authorization: string | undefined,
  ): Promise<RemoteDevice | null> {
    const settings = await this.store.getSettings()
    if (!settings.enabled) return null

    const token = authorization?.startsWith('Bearer ')
      ? authorization.slice('Bearer '.length).trim()
      : ''
    if (!token) return null

    const device = await this.store.findActiveDevice(hashToken(token))
    if (!device) return null
    void this.store.touchDevice(device.id)
    return device
  }

  private openCallsOf(deviceId: string): AbortController {
    let controller = this.openCalls.get(deviceId)
    if (!controller) {
      controller = new AbortController()
      this.openCalls.set(deviceId, controller)
    }
    return controller
  }

  /** Aborts when the device is revoked; for calls that outlast their check. */
  revocationSignal(deviceId: string): AbortSignal {
    return this.openCallsOf(deviceId).signal
  }

  async revoke(deviceId: string): Promise<boolean> {
    const revoked = await this.store.revokeDevice(deviceId)
    // Kept: a call whose token was checked just before asks for it only now.
    this.openCallsOf(deviceId).abort()
    return revoked
  }
}

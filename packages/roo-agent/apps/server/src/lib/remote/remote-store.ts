/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Persistence for the LAN remote gateway: whether it is enabled and which
 * paired devices may use it. Pairing codes themselves are short-lived and stay
 * in memory (see remote-service.ts); only the device rows are durable.
 */

import { and, desc, eq, isNull } from 'drizzle-orm'
import { getDb } from '../db'
import { remoteDevices, remoteSettings } from '../db/schema'

export interface RemoteDevice {
  id: string
  name: string
  createdAt: number
  lastSeenAt: number | null
}

export interface RemoteSettings {
  enabled: boolean
}

export interface AddRemoteDeviceInput {
  id: string
  name: string
  tokenHash: string
}

export interface RemoteStore {
  getSettings(): Promise<RemoteSettings>
  updateSettings(patch: Partial<RemoteSettings>): Promise<RemoteSettings>
  listDevices(): Promise<RemoteDevice[]>
  addDevice(input: AddRemoteDeviceInput): Promise<RemoteDevice>
  /** The device that owns this token hash, or null when unknown or revoked. */
  findActiveDevice(tokenHash: string): Promise<RemoteDevice | null>
  touchDevice(id: string): Promise<void>
  revokeDevice(id: string): Promise<boolean>
}

const SETTINGS_ID = 'default'

const DEVICE_COLUMNS = {
  id: remoteDevices.id,
  name: remoteDevices.name,
  createdAt: remoteDevices.createdAt,
  lastSeenAt: remoteDevices.lastSeenAt,
}

export const dbRemoteStore: RemoteStore = {
  async getSettings() {
    const row = getDb()
      .select({ enabled: remoteSettings.enabled })
      .from(remoteSettings)
      .where(eq(remoteSettings.id, SETTINGS_ID))
      .get()
    return { enabled: row?.enabled ?? false }
  },

  async updateSettings(patch) {
    const now = Date.now()
    const current = await this.getSettings()
    const next = { enabled: patch.enabled ?? current.enabled }
    getDb()
      .insert(remoteSettings)
      .values({ id: SETTINGS_ID, ...next, updatedAt: now })
      .onConflictDoUpdate({
        target: remoteSettings.id,
        set: { ...next, updatedAt: now },
      })
      .run()
    return next
  },

  async listDevices() {
    return getDb()
      .select(DEVICE_COLUMNS)
      .from(remoteDevices)
      .where(isNull(remoteDevices.revokedAt))
      .orderBy(desc(remoteDevices.createdAt))
      .all()
  },

  async addDevice(input) {
    const row = {
      id: input.id,
      name: input.name,
      tokenHash: input.tokenHash,
      createdAt: Date.now(),
      lastSeenAt: null,
      revokedAt: null,
    }
    getDb().insert(remoteDevices).values(row).run()
    return {
      id: row.id,
      name: row.name,
      createdAt: row.createdAt,
      lastSeenAt: row.lastSeenAt,
    }
  },

  async findActiveDevice(tokenHash) {
    return (
      getDb()
        .select(DEVICE_COLUMNS)
        .from(remoteDevices)
        .where(
          and(
            eq(remoteDevices.tokenHash, tokenHash),
            isNull(remoteDevices.revokedAt),
          ),
        )
        .get() ?? null
    )
  },

  async touchDevice(id) {
    getDb()
      .update(remoteDevices)
      .set({ lastSeenAt: Date.now() })
      .where(eq(remoteDevices.id, id))
      .run()
  },

  async revokeDevice(id) {
    const revoked = await getDb()
      .update(remoteDevices)
      .set({ revokedAt: Date.now() })
      .where(and(eq(remoteDevices.id, id), isNull(remoteDevices.revokedAt)))
      .returning({ id: remoteDevices.id })
    return revoked.length > 0
  },
}

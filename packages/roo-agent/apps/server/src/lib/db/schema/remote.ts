/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import type { InferSelectModel } from 'drizzle-orm'
import { index, integer, sqliteTable, text } from 'drizzle-orm/sqlite-core'

/**
 * Devices allowed to reach the assistant over the LAN after QR pairing.
 *
 * Only the SHA-256 of a bearer token is stored: a database copy cannot be
 * replayed as a credential, and revoking a device is a row-level decision the
 * gateway checks on every request.
 */
export const remoteDevices = sqliteTable(
  'remote_devices',
  {
    id: text('id').primaryKey(),
    name: text('name').notNull(),
    tokenHash: text('token_hash').notNull().unique(),
    createdAt: integer('created_at').notNull(),
    lastSeenAt: integer('last_seen_at'),
    /** Set instead of deleting so a revoked device stays visible to the user. */
    revokedAt: integer('revoked_at'),
  },
  (table) => [index('remote_devices_created_at_idx').on(table.createdAt)],
)

/**
 * Remote access is opt-in. A single row keyed `default` keeps the gateway
 * check a primary-key lookup, matching the memory-settings pattern.
 */
export const remoteSettings = sqliteTable('remote_settings', {
  id: text('id').primaryKey(),
  enabled: integer('enabled', { mode: 'boolean' }).notNull().default(false),
  updatedAt: integer('updated_at').notNull(),
})

export type RemoteDeviceRow = InferSelectModel<typeof remoteDevices>
export type RemoteSettingsRow = InferSelectModel<typeof remoteSettings>

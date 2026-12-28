/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import type { AcpSessionRecord, AcpSessionStore } from 'acpx/runtime'

/**
 * Session records of chats that must not be saved (incognito).
 *
 * acpx's record holds the whole conversation, and its own store writes it to
 * the data folder. Here it lives only as long as the server, which is enough
 * to resume an agent whose process was closed in between.
 */
export class UnsavedSessionStore implements AcpSessionStore {
  private readonly records = new Map<string, AcpSessionRecord>()

  constructor(private readonly onSave?: (record: AcpSessionRecord) => void) {}

  // Copies, as with a file: acpx goes on changing the record it saved.
  async load(sessionId: string): Promise<AcpSessionRecord | undefined> {
    return structuredClone(this.records.get(sessionId))
  }

  async save(record: AcpSessionRecord): Promise<void> {
    this.records.set(record.acpxRecordId, structuredClone(record))
    this.onSave?.(record)
  }

  delete(sessionId: string): void {
    this.records.delete(sessionId)
  }
}

/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * The built-in apps the user has connected, remembered locally so a launch
 * knows whether to open the Klavis session. Without any connected app the
 * server never contacts Klavis or the relay until the user opens Connect apps.
 * Only catalog app names are kept; never tokens or account details.
 */

import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  removePrivateFile,
  writePrivateFile,
} from '../../../lib/vault/secret-vault'
import { isSupportedConnector } from './catalog'

const FILE_NAME = 'klavis-connected-apps.json'

export interface ConnectedAppsStore {
  read(): Promise<string[]>
  write(serverNames: readonly string[]): Promise<void>
}

function normalize(serverNames: readonly unknown[]): string[] {
  return [
    ...new Set(
      serverNames.filter(
        (name): name is string =>
          typeof name === 'string' && isSupportedConnector(name),
      ),
    ),
  ].sort()
}

/** Keeps the list in memory only; the default when no data dir is given. */
export class MemoryConnectedAppsStore implements ConnectedAppsStore {
  private names: string[]

  constructor(initial: readonly string[] = []) {
    this.names = normalize(initial)
  }

  async read(): Promise<string[]> {
    return [...this.names]
  }

  async write(serverNames: readonly string[]): Promise<void> {
    this.names = normalize(serverNames)
  }
}

/** Keeps the list in a private file in the data directory. */
export class FileConnectedAppsStore implements ConnectedAppsStore {
  constructor(private readonly options: { dataDir: () => string }) {}

  private get filePath(): string {
    return join(this.options.dataDir(), FILE_NAME)
  }

  async read(): Promise<string[]> {
    const raw = await readFile(this.filePath, 'utf8').catch(() => '')
    if (!raw) return []
    try {
      const parsed = JSON.parse(raw) as { servers?: unknown }
      return Array.isArray(parsed.servers) ? normalize(parsed.servers) : []
    } catch {
      return []
    }
  }

  async write(serverNames: readonly string[]): Promise<void> {
    const servers = normalize(serverNames)
    if (servers.length === 0) {
      await removePrivateFile(this.filePath)
      return
    }
    await writePrivateFile(this.filePath, `${JSON.stringify({ servers })}\n`)
  }
}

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

import { randomUUID } from 'node:crypto'
import { readFile, rename } from 'node:fs/promises'
import { join } from 'node:path'
import { withFileLock } from '../../../lib/file-lock'
import { logger } from '../../../lib/logger'
import {
  removePrivateFile,
  writePrivateFile,
} from '../../../lib/vault/secret-vault'
import { isSupportedConnector } from './catalog'

const FILE_NAME = 'klavis-connected-apps.json'

export interface ConnectedAppsStore {
  read(): Promise<string[]>
  write(serverNames: readonly string[]): Promise<void>
  /** Changes the saved list, keeping what others save at the same moment. */
  update(edit: (serverNames: string[]) => string[]): Promise<void>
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

  async update(edit: (serverNames: string[]) => string[]): Promise<void> {
    this.names = normalize(edit([...this.names]))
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
    return parseServers(raw) ?? []
  }

  async write(serverNames: readonly string[]): Promise<void> {
    const servers = normalize(serverNames)
    if (servers.length === 0) {
      await removePrivateFile(this.filePath)
      return
    }
    await writePrivateFile(this.filePath, `${JSON.stringify({ servers })}\n`)
  }

  /** Two open Roos can share the file: it is locked and read again first. */
  update(edit: (serverNames: string[]) => string[]): Promise<void> {
    return withFileLock(this.filePath, async () => {
      await this.write(edit(await this.readToChange()))
    })
  }

  /** Unlike `read`, never takes a file it cannot read for an empty list. */
  private async readToChange(): Promise<string[]> {
    let raw: string
    try {
      raw = await readFile(this.filePath, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw error
    }
    const servers = parseServers(raw)
    if (servers) return servers
    await rename(this.filePath, `${this.filePath}.corrupt-${randomUUID()}`)
    logger.warn('Connected apps file is damaged; set aside, starting empty')
    return []
  }
}

/** The apps in the file, or undefined when it is damaged. */
function parseServers(raw: string): string[] | undefined {
  try {
    const { servers } = JSON.parse(raw) as { servers?: unknown }
    return Array.isArray(servers) ? normalize(servers) : undefined
  } catch {
    return undefined
  }
}

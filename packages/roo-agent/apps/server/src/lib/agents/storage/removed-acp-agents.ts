/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { getDataDir } from '../../data-dir'

export interface RemovedAcpAgentsStore {
  /** The CLIs whose agent was deleted, as in KNOWN_ACP_CLIS. */
  kinds(): Promise<string[]>
  add(kinds: readonly string[]): Promise<void>
}

const FILE_NAME = 'removed-acp-agents.json'

/**
 * Remembers for which CLIs the user deleted an agent, so a later scan does not
 * add them back as new. Only the kind is kept: an agent's command and its
 * variables can hold keys. Lives beside the server's other files, not in the
 * providers table, since nothing else reads it.
 */
export class FileRemovedAcpAgentsStore implements RemovedAcpAgentsStore {
  private writeQueue: Promise<unknown> = Promise.resolve()

  constructor(private readonly dir: string = getDataDir()) {}

  private get path(): string {
    return join(this.dir, FILE_NAME)
  }

  async kinds(): Promise<string[]> {
    let text: string
    try {
      text = await readFile(this.path, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw error
    }
    try {
      const parsed: unknown = JSON.parse(text)
      return Array.isArray(parsed)
        ? parsed.filter((kind) => typeof kind === 'string')
        : []
    } catch {
      return []
    }
  }

  async add(kinds: readonly string[]): Promise<void> {
    const write = this.writeQueue.then(async () => {
      const current = await this.kinds()
      const next = [...new Set([...current, ...kinds])]
      if (next.length === current.length) return
      await mkdir(this.dir, { recursive: true })
      const temp = `${this.path}.${process.pid}.tmp`
      await writeFile(temp, `${JSON.stringify(next)}\n`, 'utf8')
      await rename(temp, this.path)
    })
    this.writeQueue = write.catch(() => undefined)
    await write
  }
}

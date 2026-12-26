/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

/**
 * Saved site API adapters, one JSON file per site under <data dir>/site-apis.
 * Adapters hold method, URL template, parameters and response shape only;
 * authentication is the page's own cookies at call time, so nothing secret
 * is written.
 *
 * Every change locks the folder and reads the site's file again first, so
 * saves at the same moment, also from two open Roos, keep each other's.
 */

import { randomUUID } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import { readFile, rename } from 'node:fs/promises'
import { join } from 'node:path'
import { getDataDir } from '../data-dir'
import { withFileLock } from '../file-lock'
import { logger } from '../logger'
import { removePrivateFile, writePrivateFile } from '../vault/secret-vault'
import { SITE_API_LIMITS, type SiteApiAdapter, sanitizeName } from './adapters'

interface SiteFile {
  site: string
  adapters: SiteApiAdapter[]
}

const SITE_PATTERN = /^[a-z0-9.-]{1,253}$/

export class SiteApiStore {
  constructor(
    private readonly dir: string,
    private readonly now: () => number = Date.now,
  ) {}

  private file(site: string): string {
    if (!SITE_PATTERN.test(site)) throw new Error(`Not a site name: ${site}`)
    return join(this.dir, `${site}.json`)
  }

  /** Synchronous: the tool catalogue reads it while being built. */
  adapters(site: string): SiteApiAdapter[] {
    try {
      return parseAdapters(readFileSync(this.file(site), 'utf8')) ?? []
    } catch {
      return []
    }
  }

  /** The adapters to change, straight from the file. Only while locked. */
  private async adaptersToChange(site: string): Promise<SiteApiAdapter[]> {
    const path = this.file(site)
    let text: string
    try {
      text = await readFile(path, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw new Error(
        `The saved APIs of ${site} could not be read. Nothing was changed; try again in a moment.`,
      )
    }
    const adapters = parseAdapters(text)
    if (adapters) return adapters
    await rename(path, `${path}.corrupt-${randomUUID()}`)
    logger.warn('Site API file is damaged; set aside, starting empty')
    return []
  }

  /** Saves what `edit` makes of a site's adapters, unless that is nothing. */
  private change(
    site: string,
    edit: (adapters: SiteApiAdapter[]) => SiteApiAdapter[] | undefined,
  ): Promise<void> {
    return withFileLock(join(this.dir, 'site-apis'), async () => {
      const adapters = edit(await this.adaptersToChange(site))
      if (adapters) await this.write(site, adapters)
    })
  }

  /** Every saved adapter, most recently used first. */
  all(): { site: string; adapter: SiteApiAdapter }[] {
    let names: string[] = []
    try {
      names = readdirSync(this.dir)
    } catch {
      return []
    }
    return names
      .filter((name) => name.endsWith('.json'))
      .flatMap((name) => {
        const site = name.slice(0, -5)
        return SITE_PATTERN.test(site)
          ? this.adapters(site).map((adapter) => ({ site, adapter }))
          : []
      })
      .sort(
        (a, b) =>
          (b.adapter.lastUsedAt ?? b.adapter.createdAt) -
          (a.adapter.lastUsedAt ?? a.adapter.createdAt),
      )
  }

  find(site: string, name: string): SiteApiAdapter | undefined {
    return this.adapters(site).find((adapter) => adapter.name === name)
  }

  private async write(site: string, adapters: SiteApiAdapter[]): Promise<void> {
    if (adapters.length === 0) {
      await removePrivateFile(this.file(site))
      return
    }
    await writePrivateFile(
      this.file(site),
      JSON.stringify({ site, adapters } satisfies SiteFile, null, 2),
    )
  }

  /** Saves (or replaces by name) an adapter for a site. */
  async save(
    site: string,
    adapter: Omit<SiteApiAdapter, 'createdAt' | 'name'> & { name: string },
  ): Promise<SiteApiAdapter> {
    const name = sanitizeName(adapter.name)
    const saved: SiteApiAdapter = { ...adapter, name, createdAt: this.now() }
    await this.change(site, (adapters) => {
      const others = adapters.filter((a) => a.name !== name)
      if (others.length >= SITE_API_LIMITS.MAX_ADAPTERS_PER_SITE) {
        throw new Error(
          `At most ${SITE_API_LIMITS.MAX_ADAPTERS_PER_SITE} adapters per site; delete some first.`,
        )
      }
      return [...others, saved]
    })
    return saved
  }

  async remove(site: string, name: string): Promise<boolean> {
    let removed = false
    await this.change(site, (adapters) => {
      const rest = adapters.filter((adapter) => adapter.name !== name)
      removed = rest.length < adapters.length
      return removed ? rest : undefined
    })
    return removed
  }

  async markUsed(site: string, name: string): Promise<void> {
    await this.change(site, (adapters) => {
      const adapter = adapters.find((a) => a.name === name)
      if (!adapter) return undefined
      adapter.lastUsedAt = this.now()
      return adapters
    })
  }
}

/** The adapters in a site's file, or undefined when it is damaged. */
function parseAdapters(text: string): SiteApiAdapter[] | undefined {
  try {
    const { adapters } = JSON.parse(text) as SiteFile
    return Array.isArray(adapters) ? adapters : undefined
  } catch {
    return undefined
  }
}

let defaultStore: SiteApiStore | undefined

export function getSiteApiStore(): SiteApiStore {
  defaultStore ??= new SiteApiStore(join(getDataDir(), 'site-apis'))
  return defaultStore
}

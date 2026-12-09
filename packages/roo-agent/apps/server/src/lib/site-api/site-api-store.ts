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
 */

import { readdirSync, readFileSync } from 'node:fs'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { getDataDir } from '../data-dir'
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
      const parsed = JSON.parse(
        readFileSync(this.file(site), 'utf8'),
      ) as SiteFile
      return Array.isArray(parsed.adapters) ? parsed.adapters : []
    } catch {
      return []
    }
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
      await rm(this.file(site), { force: true })
      return
    }
    await mkdir(this.dir, { recursive: true })
    await writeFile(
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
    const others = this.adapters(site).filter((a) => a.name !== name)
    if (others.length >= SITE_API_LIMITS.MAX_ADAPTERS_PER_SITE) {
      throw new Error(
        `At most ${SITE_API_LIMITS.MAX_ADAPTERS_PER_SITE} adapters per site; delete some first.`,
      )
    }
    const saved: SiteApiAdapter = { ...adapter, name, createdAt: this.now() }
    await this.write(site, [...others, saved])
    return saved
  }

  async remove(site: string, name: string): Promise<boolean> {
    const adapters = this.adapters(site)
    const rest = adapters.filter((adapter) => adapter.name !== name)
    if (rest.length === adapters.length) return false
    await this.write(site, rest)
    return true
  }

  async markUsed(site: string, name: string): Promise<void> {
    const adapters = this.adapters(site)
    const adapter = adapters.find((a) => a.name === name)
    if (!adapter) return
    adapter.lastUsedAt = this.now()
    await this.write(site, adapters)
  }
}

let defaultStore: SiteApiStore | undefined

export function getSiteApiStore(): SiteApiStore {
  defaultStore ??= new SiteApiStore(join(getDataDir(), 'site-apis'))
  return defaultStore
}

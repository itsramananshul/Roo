/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * The user's own Klavis API key. App connectors call Klavis directly with it;
 * without one they go through the built-in relay. ROO_KLAVIS_API_KEY wins over the saved
 * key so a launch script can supply it; otherwise the key the user saves in
 * Settings lives in a private file in the data directory.
 */

import { chmod, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { readEnv } from '@roo/shared/env/roo-env'

export const KLAVIS_API_KEY_ENV = 'ROO_KLAVIS_API_KEY'
const KEY_FILE_NAME = 'klavis-api-key'
const KEY_FILE_MODE = 0o600
const MAX_KEY_LENGTH = 512

export type KlavisApiKeySource = 'env' | 'settings'

export interface KlavisApiKey {
  key: string
  source: KlavisApiKeySource
}

/** Trims a pasted key and rejects anything that cannot be a bearer token. */
export function normalizeKlavisApiKey(input: string): string {
  const key = input.trim()
  if (!key) throw new Error('Enter a Klavis API key.')
  if (key.length > MAX_KEY_LENGTH) {
    throw new Error('That Klavis API key is too long.')
  }
  if (/\s/.test(key)) {
    throw new Error('A Klavis API key cannot contain spaces or line breaks.')
  }
  return key
}

export class KlavisApiKeyStore {
  constructor(
    private readonly options: {
      dataDir: () => string
      env?: Record<string, string | undefined>
    },
  ) {}

  private get filePath(): string {
    return join(this.options.dataDir(), KEY_FILE_NAME)
  }

  /** The key to use, or null when the user has not provided one. */
  async read(): Promise<KlavisApiKey | null> {
    const fromEnv = readEnv(
      KLAVIS_API_KEY_ENV,
      this.options.env ?? process.env,
    )?.trim()
    if (fromEnv) return { key: fromEnv, source: 'env' }
    const saved = await readFile(this.filePath, 'utf8').catch(() => '')
    const key = saved.trim()
    return key ? { key, source: 'settings' } : null
  }

  async save(input: string): Promise<KlavisApiKey> {
    const key = normalizeKlavisApiKey(input)
    await mkdir(dirname(this.filePath), { recursive: true })
    await writeFile(this.filePath, `${key}\n`, { mode: KEY_FILE_MODE })
    await chmod(this.filePath, KEY_FILE_MODE)
    return { key, source: 'settings' }
  }

  async clear(): Promise<void> {
    await rm(this.filePath, { force: true })
  }
}

/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Streams a release asset to the updates directory and proves it is the file
 * GitHub described: the byte count must equal the asset's size, and when the
 * API returns a `digest` (`sha256:<hex>`) the SHA-256 must match too. The
 * file is written as `<name>.part` and renamed only after both checks pass,
 * so a half-downloaded or tampered installer is never left under its final
 * name for the install step to pick up.
 */

import { createHash } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { mkdir, rename, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import type { ReleaseAssetInfo } from './asset-selection'

/** Release installers are a few hundred MB; refuse anything absurd. */
export const MAX_ASSET_BYTES = 4 * 1024 * 1024 * 1024

const SAFE_ASSET_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/

export class AssetDownloadError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'AssetDownloadError'
  }
}

/** Returns the lowercase hex SHA-256 from a GitHub digest, or null. */
export function parseSha256Digest(
  digest: string | null | undefined,
): string | null {
  const match = /^sha256:([0-9a-fA-F]{64})$/.exec(digest?.trim() ?? '')
  return match ? (match[1] as string).toLowerCase() : null
}

export function assertSafeAssetName(name: string): void {
  if (!SAFE_ASSET_NAME.test(name) || name.includes('..')) {
    throw new AssetDownloadError(`Refusing unsafe asset name: ${name}`)
  }
}

async function sha256File(path: string): Promise<string> {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer)
  return hash.digest('hex')
}

/**
 * True when `path` already holds this exact asset (size, and digest when
 * known), so a repeated download or an install after restart can reuse it.
 */
export async function isVerifiedDownload(
  path: string,
  asset: Pick<ReleaseAssetInfo, 'size' | 'digest'>,
): Promise<boolean> {
  try {
    const info = await stat(path)
    if (!info.isFile() || info.size !== asset.size) return false
    const expected = parseSha256Digest(asset.digest)
    if (!expected) return false
    return (await sha256File(path)) === expected
  } catch {
    return false
  }
}

/**
 * Renames a finished download. On Windows a virus scanner or the search
 * indexer often opens a new file for a moment, and the rename then fails with
 * one of these codes; that must not throw away the whole download.
 */
export async function renameWhenFree(
  from: string,
  to: string,
  options: { renameImpl?: typeof rename; delayMs?: number } = {},
): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await (options.renameImpl ?? rename)(from, to)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? ''
      if (attempt >= 40 || !['EBUSY', 'EPERM', 'EACCES'].includes(code)) {
        throw error
      }
      await new Promise((retry) => setTimeout(retry, options.delayMs ?? 250))
    }
  }
}

export interface DownloadProgress {
  received: number
  total: number
}

export interface DownloadResult {
  path: string
  sha256: string
  /** True when the sha256 was checked against GitHub's digest. */
  digestVerified: boolean
}

export async function downloadReleaseAsset(options: {
  asset: ReleaseAssetInfo
  directory: string
  fetchImpl?: typeof fetch
  onProgress?: (progress: DownloadProgress) => void
  signal?: AbortSignal
}): Promise<DownloadResult> {
  const { asset, directory } = options
  assertSafeAssetName(asset.name)
  if (asset.size <= 0 || asset.size > MAX_ASSET_BYTES) {
    throw new AssetDownloadError(`Unexpected asset size ${asset.size}.`)
  }
  const expectedSha = parseSha256Digest(asset.digest)
  // An installer replaces the running app, so it is never accepted on size
  // alone: GitHub publishes a SHA-256 for every release asset, and a release
  // without one is refused rather than installed unverified.
  if (!expectedSha) {
    throw new AssetDownloadError(
      'GitHub published no SHA-256 checksum for this file, so Roo will not install it. Download it from the release page and install it by hand if you trust it.',
    )
  }
  const finalPath = join(directory, asset.name)
  const partPath = `${finalPath}.part`
  await mkdir(directory, { recursive: true, mode: 0o700 })

  let response: Response
  try {
    response = await (options.fetchImpl ?? fetch)(asset.url, {
      headers: {
        Accept: 'application/octet-stream',
        'User-Agent': 'Roo-Updater',
      },
      redirect: 'follow',
      signal: options.signal,
    })
  } catch (error) {
    throw new AssetDownloadError(
      `Download failed: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
  if (!response.ok || !response.body) {
    throw new AssetDownloadError(
      `Download failed with HTTP ${response.status}.`,
    )
  }

  const hash = createHash('sha256')
  let received = 0
  const out = createWriteStream(partPath, { mode: 0o600 })
  const writeFailed = new Promise<never>((_, reject) => {
    out.once('error', (error) => reject(error))
  })
  writeFailed.catch(() => undefined)

  const reader = response.body.getReader()
  const cancelRead = () => {
    void reader.cancel().catch(() => undefined)
  }
  options.signal?.addEventListener('abort', cancelRead, { once: true })
  if (options.signal?.aborted) cancelRead()
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      received += value.byteLength
      if (received > asset.size) {
        await reader.cancel().catch(() => undefined)
        throw new AssetDownloadError(
          `Download is larger than the ${asset.size} bytes GitHub listed.`,
        )
      }
      hash.update(value)
      if (!out.write(value)) {
        await Promise.race([
          new Promise<void>((resolveDrain) =>
            out.once('drain', () => resolveDrain()),
          ),
          writeFailed,
        ])
      }
      options.onProgress?.({ received, total: asset.size })
    }
    await Promise.race([
      new Promise<void>((resolveEnd) => out.end(() => resolveEnd())),
      writeFailed,
    ])
  } catch (error) {
    out.destroy()
    await rm(partPath, { force: true })
    if (error instanceof AssetDownloadError) throw error
    throw new AssetDownloadError(
      `Download failed: ${error instanceof Error ? error.message : String(error)}`,
    )
  } finally {
    options.signal?.removeEventListener('abort', cancelRead)
  }

  if (received !== asset.size) {
    await rm(partPath, { force: true })
    throw new AssetDownloadError(
      `Download size mismatch: got ${received} bytes, expected ${asset.size}.`,
    )
  }
  const sha256 = hash.digest('hex')
  if (sha256 !== expectedSha) {
    await rm(partPath, { force: true })
    throw new AssetDownloadError(
      'Downloaded file does not match the SHA-256 digest GitHub published.',
    )
  }
  await renameWhenFree(partPath, finalPath)
  return { path: finalPath, sha256, digestVerified: true }
}

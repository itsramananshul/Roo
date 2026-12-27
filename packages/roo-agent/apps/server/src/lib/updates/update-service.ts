/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Roo's self-updater, driven by GitHub Releases on the owner's repository.
 *
 *   GET  /updates/status   check (cached ~1h) + download progress + last install
 *   POST /updates/download stream the installer into the updates dir, verified
 *   POST /updates/install  hand the verified installer to the OS (installer.ts)
 *
 * One instance lives for the server's lifetime and owns all update state, so
 * concurrent status polls share one GitHub request and one download. Nothing
 * here touches the user's data directory beyond its own `updates/` folder,
 * and an unreachable or rate-limited GitHub always yields `available: null`
 * with an error, never a guessed "up to date".
 */

import { existsSync, readFileSync } from 'node:fs'
import { readdir, rm } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { logger } from '../logger'
import {
  downloadReleaseAsset,
  isVerifiedDownload,
  parseSha256Digest,
} from './asset-download'
import {
  isInstallerName,
  type ReleaseAssetInfo,
  selectReleaseAsset,
  toUpdateTarget,
  type UpdateArch,
  type UpdatePlatform,
} from './asset-selection'
import {
  type CurrentVersionSource,
  detectRunningAppBundle,
  resolveCurrentVersion,
} from './current-version'
import { missingSpaceMessage } from './disk-space'
import {
  fetchLatestRelease,
  type GithubRelease,
  ReleaseCheckError,
  type ReleaseCheckErrorKind,
  resolveUpdateRepo,
} from './github-releases'
import {
  type DetachedSpawner,
  detectWindowsInstallDir,
  INSTALL_RESULT_NAME,
  InstallError,
  isQuitSecret,
  startMacInstall,
  startWindowsInstall,
} from './installer'
import { compareVersions, normalizeVersionTag } from './version-compare'

export const STATUS_CACHE_TTL_MS = 60 * 60 * 1000
/** Failed checks are retried sooner than successful ones are refreshed. */
export const ERROR_CACHE_TTL_MS = 5 * 60 * 1000
/** A GitHub request that has not answered by then is given up. */
export const REQUEST_TIMEOUT_MS = 15 * 1000
/** A download that receives no bytes for this long fails. */
export const DOWNLOAD_STALL_TIMEOUT_MS = 15 * 1000

export interface UpdateAssetStatus {
  name: string
  size: number
  url: string
  sha256?: string
}

export type DownloadPhase = 'idle' | 'downloading' | 'ready' | 'failed'

export interface DownloadStatus {
  phase: DownloadPhase
  version: string | null
  received: number
  total: number
  /** True when the file was checked against GitHub's published SHA-256. */
  digestVerified?: boolean
  error?: string
}

export interface LastInstallResult {
  result: 'ok' | 'failed'
  reason: string
  at: string
  /** The version the helper was installing, when it recorded one. */
  version?: string
}

export interface UpdateStatus {
  repo: string
  current: string | null
  currentSource: CurrentVersionSource
  latest: string | null
  /** null means unknown: the check failed or a version could not be read. */
  available: boolean | null
  notes: string | null
  releaseName: string | null
  releaseUrl: string | null
  publishedAt: string | null
  asset: UpdateAssetStatus | null
  checkedAt: string | null
  error?: string
  errorKind?: ReleaseCheckErrorKind | 'unsupported_platform'
  download: DownloadStatus
  install: {
    supported: boolean
    reason?: string
    bundlePath?: string | null
    lastResult?: LastInstallResult | null
  }
}

interface CheckResult {
  at: number
  release: GithubRelease | null
  error: ReleaseCheckError | null
}

export interface UpdateServiceOptions {
  serverVersion: string
  resourcesDir?: string
  repo?: string
  apiBase?: string
  fetchImpl?: typeof fetch
  platform?: NodeJS.Platform
  arch?: string
  updatesDir?: string
  bundlePath?: string | null
  /** Windows install folder (holds Roo.exe); detected from resourcesDir by default. */
  installDir?: string | null
  /** Lets tests download from a loopback HTTP server; production needs https. */
  allowLoopbackHttp?: boolean
  spawner?: DetachedSpawner
  /** Free bytes on the drive of a path; null when unknown. */
  freeBytes?: (path: string) => Promise<number | null>
  /** How long a GitHub request may take before it is given up. */
  requestTimeoutMs?: number
  /** How long a download may go without receiving bytes before it fails. */
  downloadStallTimeoutMs?: number
  now?: () => number
  env?: NodeJS.ProcessEnv
}

/** Where installers are downloaded. ROO_UPDATES_DIR overrides it. */
export function defaultUpdatesDir(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const override = env.ROO_UPDATES_DIR?.trim()
  if (override) return override
  if (platform === 'darwin') {
    return join(homedir(), 'Library', 'Application Support', 'Roo', 'updates')
  }
  if (platform === 'win32') {
    const base = env.LOCALAPPDATA?.trim() || join(homedir(), 'AppData', 'Local')
    return join(base, 'Roo', 'updates')
  }
  return join(homedir(), '.roo', 'updates')
}

function isAllowedDownloadUrl(
  url: string,
  allowLoopbackHttp: boolean,
): boolean {
  try {
    const parsed = new URL(url)
    if (parsed.protocol === 'https:') return true
    return (
      allowLoopbackHttp &&
      parsed.protocol === 'http:' &&
      (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost')
    )
  } catch {
    return false
  }
}

export class UpdateService {
  private readonly repo: string
  private readonly target: { platform: UpdatePlatform; arch: UpdateArch } | null
  private readonly updatesDir: string
  private readonly bundlePath: string | null
  private readonly installDir: string | null
  private readonly now: () => number
  private cache: CheckResult | null = null
  private inflight: {
    promise: Promise<CheckResult>
    controller: AbortController
  } | null = null
  private download: DownloadStatus = {
    phase: 'idle',
    version: null,
    received: 0,
    total: 0,
  }
  private downloadPath: string | null = null
  private downloading: Promise<void> | null = null
  /** The release and asset of the verified download, kept for offline installs. */
  private downloadedAsset: ReleaseAssetInfo | null = null
  private lastRelease: GithubRelease | null = null

  constructor(private readonly options: UpdateServiceOptions) {
    const env = options.env ?? process.env
    const platform = options.platform ?? process.platform
    this.repo = options.repo ?? resolveUpdateRepo(env)
    this.target = toUpdateTarget(platform, options.arch ?? process.arch)
    this.updatesDir = options.updatesDir ?? defaultUpdatesDir(platform, env)
    this.bundlePath =
      options.bundlePath !== undefined
        ? options.bundlePath
        : platform === 'darwin'
          ? detectRunningAppBundle({
              resourcesDir: options.resourcesDir,
              execPath: process.execPath,
              env,
            })
          : null
    this.installDir =
      options.installDir !== undefined
        ? options.installDir
        : platform === 'win32'
          ? detectWindowsInstallDir({ resourcesDir: options.resourcesDir, env })
          : null
    this.now = options.now ?? Date.now
  }

  /** Whether a request to quit Roo comes from the install helper. */
  isQuitSecret(secret: string | undefined): Promise<boolean> {
    return isQuitSecret(this.updatesDir, secret)
  }

  /** Current status; re-checks GitHub when the cache is stale or `refresh`. */
  async getStatus(options: { refresh?: boolean } = {}): Promise<UpdateStatus> {
    const check = await this.check(options.refresh === true)
    return this.buildStatus(check)
  }

  private isFresh(check: CheckResult): boolean {
    const age = this.now() - check.at
    if (!check.error) return age < STATUS_CACHE_TTL_MS
    if (check.error.kind === 'rate_limited' && check.error.retryAfter) {
      return (
        this.now() <
        Math.min(check.error.retryAfter, check.at + STATUS_CACHE_TTL_MS)
      )
    }
    return age < ERROR_CACHE_TTL_MS
  }

  private async check(refresh: boolean): Promise<CheckResult> {
    if (!refresh && this.cache && this.isFresh(this.cache)) return this.cache
    if (this.inflight) {
      if (!refresh) return this.inflight.promise
      this.inflight.controller.abort()
    }
    const controller = new AbortController()
    const timeoutMs = this.options.requestTimeoutMs ?? REQUEST_TIMEOUT_MS
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      controller.abort()
    }, timeoutMs)
    const entry = {
      controller,
      promise: (async (): Promise<CheckResult> => {
        try {
          const release = await fetchLatestRelease({
            repo: this.repo,
            apiBase: this.options.apiBase,
            fetchImpl: this.options.fetchImpl,
            signal: controller.signal,
          })
          this.lastRelease = release
          return { at: this.now(), release, error: null }
        } catch (error) {
          const classified =
            error instanceof ReleaseCheckError
              ? error
              : new ReleaseCheckError(
                  'offline',
                  `Could not reach GitHub: ${error instanceof Error ? error.message : String(error)}`,
                )
          const message = timedOut
            ? `Could not reach GitHub: timed out after ${timeoutMs} ms.`
            : classified.message
          logger.warn('Update check failed', {
            kind: classified.kind,
            error: message,
          })
          return {
            at: this.now(),
            release: null,
            error: new ReleaseCheckError(
              classified.kind,
              message,
              classified.retryAfter,
            ),
          }
        }
      })(),
    }
    this.inflight = entry
    try {
      const result = await entry.promise
      if (this.inflight === entry) {
        this.inflight = null
        // A timeout is a normal failed check and is cached; only an aborted
        // older check replaced by a refresh must not overwrite the cache.
        if (!controller.signal.aborted || timedOut) this.cache = result
      }
      return result
    } finally {
      clearTimeout(timer)
      if (this.inflight === entry) this.inflight = null
    }
  }

  /** Release details of a verified download, so it stays usable without GitHub. */
  private readyDownloadRelease(): Pick<
    UpdateStatus,
    'latest' | 'notes' | 'releaseName' | 'releaseUrl' | 'publishedAt' | 'asset'
  > | null {
    const version = this.download.version
    const asset = this.downloadedAsset
    if (
      this.download.phase !== 'ready' ||
      !this.downloadPath ||
      !asset ||
      !version
    ) {
      return null
    }
    const release =
      this.lastRelease &&
      normalizeVersionTag(this.lastRelease.tagName) === version
        ? this.lastRelease
        : null
    const sha256 = parseSha256Digest(asset.digest)
    return {
      latest: version,
      notes: release?.body ?? null,
      releaseName: release?.name ?? null,
      releaseUrl: release?.htmlUrl ?? null,
      publishedAt: release?.publishedAt ?? null,
      asset: {
        name: asset.name,
        size: asset.size,
        url: asset.url,
        ...(sha256 ? { sha256 } : {}),
      },
    }
  }

  private currentVersion() {
    return resolveCurrentVersion({
      bundlePath: this.bundlePath,
      serverVersion: this.options.serverVersion,
    })
  }

  private selectAsset(
    release: GithubRelease,
    version: string,
  ): ReleaseAssetInfo | null {
    if (!this.target) return null
    return selectReleaseAsset(
      release.assets,
      version,
      this.target.platform,
      this.target.arch,
    )
  }

  private readLastInstall(): LastInstallResult | null {
    const path = join(this.updatesDir, INSTALL_RESULT_NAME)
    if (!existsSync(path)) return null
    try {
      const parsed = JSON.parse(
        readFileSync(path, 'utf8'),
      ) as Partial<LastInstallResult>
      if (parsed.result !== 'ok' && parsed.result !== 'failed') return null
      return {
        result: parsed.result,
        reason: String(parsed.reason ?? ''),
        at: String(parsed.at ?? ''),
        ...(typeof parsed.version === 'string' && parsed.version
          ? { version: parsed.version }
          : {}),
      }
    } catch {
      return null
    }
  }

  private installSupport(): UpdateStatus['install'] {
    const lastResult = this.readLastInstall()
    if (!this.target) {
      return {
        supported: false,
        reason: 'Roo is not published for this platform.',
        lastResult,
      }
    }
    if (this.target.platform === 'darwin' && !this.bundlePath) {
      return {
        supported: false,
        reason: 'This server is not running from an installed Roo.app.',
        bundlePath: null,
        lastResult,
      }
    }
    if (this.target.platform === 'win32' && !this.installDir) {
      return {
        supported: false,
        reason: 'This server is not running from an installed Roo.',
        bundlePath: null,
        lastResult,
      }
    }
    return {
      supported: true,
      bundlePath:
        this.target.platform === 'win32' ? this.installDir : this.bundlePath,
      lastResult,
    }
  }

  private buildStatus(check: CheckResult): UpdateStatus {
    const current = this.currentVersion()
    const base: UpdateStatus = {
      repo: this.repo,
      current: current.version,
      currentSource: current.source,
      latest: null,
      available: null,
      notes: null,
      releaseName: null,
      releaseUrl: null,
      publishedAt: null,
      asset: null,
      checkedAt: new Date(check.at).toISOString(),
      download: { ...this.download },
      install: this.installSupport(),
    }
    if (check.error || !check.release) {
      const error = check.error?.message ?? 'Update check failed.'
      const errorKind = check.error?.kind ?? 'http_error'
      const ready = this.readyDownloadRelease()
      if (ready) {
        return this.withRelevantInstall({
          ...base,
          ...ready,
          available: true,
          error,
          errorKind,
        })
      }
      return this.withRelevantInstall({ ...base, error, errorKind })
    }

    const release = check.release
    const latest = normalizeVersionTag(release.tagName)
    const status: UpdateStatus = {
      ...base,
      latest,
      notes: release.body,
      releaseName: release.name,
      releaseUrl: release.htmlUrl,
      publishedAt: release.publishedAt,
    }
    if (!latest) {
      return this.withRelevantInstall({
        ...status,
        error: `The latest release tag "${release.tagName}" is not a version.`,
        errorKind: 'invalid_response',
      })
    }
    const order = current.version
      ? compareVersions(latest, current.version)
      : null
    status.available = order === null ? null : order > 0
    if (order === null && !current.version) {
      status.error = 'The installed Roo version is unknown.'
    }

    const asset = this.selectAsset(release, latest)
    if (asset) {
      const sha256 = parseSha256Digest(asset.digest)
      status.asset = {
        name: asset.name,
        size: asset.size,
        url: asset.url,
        ...(sha256 ? { sha256 } : {}),
      }
    } else if (status.available) {
      status.error = this.target
        ? `Release ${latest} has no installer for this computer.`
        : 'Roo is not published for this platform.'
      status.errorKind = 'unsupported_platform'
    }
    return this.withRelevantInstall(status)
  }

  /** A failure for an update that is no longer pending is only noise. */
  private withRelevantInstall(status: UpdateStatus): UpdateStatus {
    const last = status.install.lastResult
    if (!last || last.result !== 'failed') return status
    let obsolete = status.available === false
    if (!obsolete && last.version && status.current) {
      const order = compareVersions(status.current, last.version)
      obsolete = order !== null && order >= 0
    }
    return obsolete
      ? { ...status, install: { ...status.install, lastResult: null } }
      : status
  }

  /**
   * Starts (or joins) the download of the latest release's installer and
   * returns immediately; progress is reported through getStatus().
   */
  async startDownload(): Promise<UpdateStatus> {
    const check = await this.check(false)
    const status = this.buildStatus(check)
    if (this.downloading) return status
    if (
      this.download.phase === 'ready' &&
      this.downloadPath &&
      this.downloadedAsset &&
      this.download.version === status.latest &&
      (await isVerifiedDownload(this.downloadPath, this.downloadedAsset))
    ) {
      return status
    }
    if (!status.available || !status.latest || !check.release) {
      throw new UpdateActionError(
        status.error ?? 'No newer version is available to download.',
        409,
      )
    }
    const asset = this.selectAsset(check.release, status.latest)
    if (!asset) {
      throw new UpdateActionError(
        status.error ?? 'No installer for this computer.',
        409,
      )
    }
    if (
      !isAllowedDownloadUrl(asset.url, this.options.allowLoopbackHttp === true)
    ) {
      throw new UpdateActionError('Refusing a non-HTTPS download URL.', 400)
    }

    const version = status.latest
    const finalPath = join(this.updatesDir, asset.name)
    if (await isVerifiedDownload(finalPath, asset)) {
      this.downloadPath = finalPath
      this.downloadedAsset = asset
      this.download = {
        phase: 'ready',
        version,
        received: asset.size,
        total: asset.size,
        digestVerified: Boolean(parseSha256Digest(asset.digest)),
      }
      return this.buildStatus(check)
    }
    await this.removeOldDownloads(asset.name)
    await this.requireDiskSpace(asset.size)
    // Another call can have started the download in the meantime.
    if (this.downloading) return this.buildStatus(check)

    this.downloadPath = null
    this.downloadedAsset = null
    this.download = {
      phase: 'downloading',
      version,
      received: 0,
      total: asset.size,
    }
    const controller = new AbortController()
    const stallTimeoutMs =
      this.options.downloadStallTimeoutMs ?? DOWNLOAD_STALL_TIMEOUT_MS
    let stalled = false
    let stallTimer: ReturnType<typeof setTimeout> | undefined
    const armStall = () => {
      if (stallTimer) clearTimeout(stallTimer)
      stallTimer = setTimeout(() => {
        stalled = true
        controller.abort()
      }, stallTimeoutMs)
    }
    armStall()
    this.downloading = downloadReleaseAsset({
      asset,
      directory: this.updatesDir,
      fetchImpl: this.options.fetchImpl,
      signal: controller.signal,
      onProgress: ({ received, total }) => {
        armStall()
        this.download = { ...this.download, received, total }
      },
    })
      .then((result) => {
        this.downloadPath = result.path
        this.downloadedAsset = asset
        this.download = {
          phase: 'ready',
          version,
          received: asset.size,
          total: asset.size,
          digestVerified: result.digestVerified,
        }
        logger.info('Update downloaded', { version, asset: asset.name })
      })
      .catch((error: unknown) => {
        const timeout =
          stallTimeoutMs >= 1000
            ? `${Math.round(stallTimeoutMs / 1000)} seconds`
            : `${stallTimeoutMs} ms`
        const message = stalled
          ? `Download timed out: no data arrived for ${timeout}.`
          : error instanceof Error
            ? error.message
            : String(error)
        this.download = { ...this.download, phase: 'failed', error: message }
        logger.warn('Update download failed', { version, error: message })
      })
      .finally(() => {
        if (stallTimer) clearTimeout(stallTimer)
        this.downloading = null
      })
    return this.buildStatus(check)
  }

  /** Deletes the installers of earlier updates, finished or not. */
  private async removeOldDownloads(keep: string): Promise<void> {
    const names = await readdir(this.updatesDir).catch(() => [])
    for (const name of names) {
      if (!isInstallerName(name) || name.startsWith(keep)) continue
      await rm(join(this.updatesDir, name), { force: true }).catch(
        (error: unknown) =>
          logger.warn('Could not delete an old download', {
            name,
            error: error instanceof Error ? error.message : String(error),
          }),
      )
    }
  }

  /** Windows: refuses before anything is downloaded or Roo is closed. */
  private async requireDiskSpace(downloadBytes: number): Promise<void> {
    if (this.target?.platform !== 'win32' || !this.installDir) return
    const message = await missingSpaceMessage({
      downloadBytes,
      updatesDir: this.updatesDir,
      installDir: this.installDir,
      freeBytes: this.options.freeBytes,
    })
    if (message) throw new UpdateActionError(message, 409)
  }

  /** Resolves when the current download (if any) settles. For tests and callers that wait. */
  async waitForDownload(): Promise<void> {
    await this.downloading
  }

  /** The install being started, shared by concurrent callers. */
  private installing: Promise<InstallStarted> | null = null

  /**
   * Hands the verified installer to the OS. On both platforms a detached
   * helper quits Roo (browser first, which stops this server too), installs
   * and relaunches it. The server must not exit by itself first: on Windows
   * the launcher would restart a server that exits while the browser is open.
   *
   * Single-flight: a second call while one is starting (a double click, two
   * windows) gets the same result instead of a second helper.
   */
  install(): Promise<InstallStarted> {
    if (this.installing) return this.installing
    const starting = this.startInstall().finally(() => {
      this.installing = null
    })
    this.installing = starting
    return starting
  }

  private async startInstall(): Promise<InstallStarted> {
    const support = this.installSupport()
    if (!support.supported || !this.target) {
      throw new UpdateActionError(
        support.reason ?? 'Install is not supported here.',
        409,
      )
    }
    const check = await this.check(false)
    const status = this.buildStatus(check)
    let asset =
      check.release && status.latest
        ? this.selectAsset(check.release, status.latest)
        : null
    let version = status.latest
    if (
      !asset &&
      this.download.phase === 'ready' &&
      this.downloadedAsset &&
      this.download.version
    ) {
      asset = this.downloadedAsset
      version = this.download.version
    }
    if (
      this.download.phase !== 'ready' ||
      !this.downloadPath ||
      !asset ||
      this.download.version !== version
    ) {
      throw new UpdateActionError(
        'Download the update before installing it.',
        409,
      )
    }
    if (!(await isVerifiedDownload(this.downloadPath, asset))) {
      this.download = {
        ...this.download,
        phase: 'failed',
        error: 'The downloaded file changed on disk.',
      }
      throw new UpdateActionError(
        'The downloaded installer no longer verifies; download it again.',
        409,
      )
    }
    await this.requireDiskSpace(0)

    try {
      if (this.target.platform === 'darwin') {
        const { logPath } = await startMacInstall({
          dmgPath: this.downloadPath,
          bundlePath: this.bundlePath as string,
          updatesDir: this.updatesDir,
          version: version ?? undefined,
          spawner: this.options.spawner,
          env: this.options.env,
        })
        logger.info('Update install helper started', { version: status.latest })
        return { started: true, platform: 'darwin', logPath }
      }
      const { logPath } = await startWindowsInstall({
        installerPath: this.downloadPath,
        installDir: this.installDir as string,
        updatesDir: this.updatesDir,
        version: status.latest ?? undefined,
        spawner: this.options.spawner,
        env: this.options.env,
      })
      logger.info('Update install helper started', { version: status.latest })
      return { started: true, platform: 'win32', logPath }
    } catch (error) {
      if (error instanceof InstallError)
        throw new UpdateActionError(error.message, 409)
      throw error
    }
  }
}

type InstallStarted = {
  started: true
  platform: UpdatePlatform
  logPath?: string
}

export class UpdateActionError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 409 | 500,
  ) {
    super(message)
    this.name = 'UpdateActionError'
  }
}

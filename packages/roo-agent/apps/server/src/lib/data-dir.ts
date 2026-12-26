import { unlinkSync } from 'node:fs'
import {
  chmod,
  lstat,
  mkdir,
  readdir,
  realpath,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises'
import { join } from 'node:path'
import { PATHS } from '@roo/shared/constants/paths'
import {
  getDataDirOverride,
  migrateLegacyData,
  resolveDataDir,
  resolveDbPath,
} from '@roo/shared/data-dir'
import type { ServerDiscoveryConfig } from '@roo/shared/types/server-config'
import { logger } from './logger'
import { writePrivateFile } from './vault/secret-vault'

export const TOOL_OUTPUT_DIR_MODE = 0o700
export const TOOL_OUTPUT_FILE_MODE = 0o600

/**
 * The server's state directory: ROO_DIR (or the legacy BROWSEROS_DIR) when
 * set, otherwise ~/.roo (~/.roo-dev in development), or ~/.browseros while
 * that still holds the data the startup migration has not moved.
 */
export function getDataDir(): string {
  return resolveDataDir()
}

export function logDevelopmentDataDir(): void {
  if (process.env.NODE_ENV !== 'development') return
  logger.info(`Using development Roo data directory: ${getDataDir()}`)
}

/**
 * Moves ~/.browseros to ~/.roo and browseros.sqlite to roo.sqlite, once, before
 * the database opens. Tests never run it against the real home directory:
 * without an explicit ROO_DIR it does nothing under NODE_ENV=test.
 */
export function migrateLegacyDataDir(): void {
  if (process.env.NODE_ENV === 'test' && !getDataDirOverride()) return
  const report = migrateLegacyData()
  for (const { from, to } of report.moved) {
    logger.info('Moved pre-rename data to its Roo name', { from, to })
  }
  for (const warning of report.warnings) {
    logger.warn(`Data migration: ${warning}`)
  }
}

export function getSessionsDir(): string {
  return join(getDataDir(), PATHS.SESSIONS_DIR_NAME)
}

export function getCacheDir(): string {
  return join(getDataDir(), PATHS.CACHE_DIR_NAME)
}

/** Returns the ready-to-use directory for large generated tool outputs. */
export async function getToolOutputDir(): Promise<string> {
  const outputDirPath = join(getDataDir(), 'tool-output')
  await mkdir(outputDirPath, {
    recursive: true,
    mode: TOOL_OUTPUT_DIR_MODE,
  })
  const info = await lstat(outputDirPath)
  if (!info.isDirectory() || info.isSymbolicLink()) {
    throw new Error('Roo tool output directory must be a real directory.')
  }
  const outputDir = await realpath(outputDirPath)
  await chmod(outputDir, TOOL_OUTPUT_DIR_MODE)
  return outputDir
}

/** Writes a generated tool output file with private owner-only permissions. */
export async function writeToolOutputFile(
  filePath: string,
  content: string,
): Promise<void> {
  await writeFile(filePath, content, {
    encoding: 'utf-8',
    flag: 'wx',
    mode: TOOL_OUTPUT_FILE_MODE,
  })
  await chmod(filePath, TOOL_OUTPUT_FILE_MODE)
}

/** Writes binary tool output (PDFs, downloads) with the same owner-only permissions. */
export async function writeToolOutputBinaryFile(
  filePath: string,
  content: Uint8Array,
): Promise<void> {
  await writeFile(filePath, content, {
    flag: 'wx',
    mode: TOOL_OUTPUT_FILE_MODE,
  })
  await chmod(filePath, TOOL_OUTPUT_FILE_MODE)
}

/** Returns the durable SQLite database path for local Roo server state. */
export function getDbPath(): string {
  return resolveDbPath(getDataDir())
}

function getServerConfigPath(): string {
  return join(getDataDir(), PATHS.SERVER_CONFIG_FILE_NAME)
}

export async function writeServerConfig(
  config: ServerDiscoveryConfig,
): Promise<void> {
  await writePrivateFile(
    getServerConfigPath(),
    `${JSON.stringify(config, null, 2)}\n`,
  )
}

/**
 * Synchronous, so not in line with a save under way: the process exits right
 * after it. A save that still lands leaves what a killed server leaves too.
 */
export function removeServerConfigSync(): void {
  try {
    unlinkSync(getServerConfigPath())
  } catch {
    return
  }
}

export async function ensureDataDir(): Promise<void> {
  logDevelopmentDataDir()
  await mkdir(getSessionsDir(), { recursive: true })
  await getToolOutputDir()
}

export async function cleanOldSessions(): Promise<void> {
  const sessionsDir = getSessionsDir()
  let entries: string[]
  try {
    entries = await readdir(sessionsDir)
  } catch {
    return
  }

  const cutoff = Date.now() - PATHS.SESSION_RETENTION_DAYS * 24 * 60 * 60 * 1000
  let removed = 0

  for (const entry of entries) {
    const entryPath = join(sessionsDir, entry)
    try {
      const info = await stat(entryPath)
      if (info.isDirectory() && info.mtimeMs < cutoff) {
        await rm(entryPath, { recursive: true })
        removed++
      }
    } catch {
      // skip entries that were already removed or inaccessible
    }
  }

  if (removed > 0) {
    logger.info(`Cleaned ${removed} stale session directories`)
  }
}

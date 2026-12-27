/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Which local files the document tools may open.
 *
 * The rule mirrors filesystem_read (apps/server/src/tools/filesystem/read.ts)
 * so the document tools never become a wider window onto the disk:
 *
 *   caller                          readable
 *   ------------------------------  -------------------------------------------
 *   unleased MCP client             any file in the tool output dir
 *   leased agent, read-only scope   tool-output files granted to this session
 *   leased agent, chat turn         granted tool output + selected workspace
 *                                   + the user's Downloads directory
 *   leased agent, scope unknown     granted tool output only
 *
 * "Granted" is the same per-conversation BrowserOutputFileAccess set that
 * filesystem_read checks: a file appears there only after a tool returned it
 * to this agent. The server records the scope and workspace for a session with
 * setDocumentReadScope() each turn; until it has, the strict row applies.
 * Roo's own state directory is never readable except its tool output.
 */

import { readFile, realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, relative, resolve, win32 } from 'node:path'
import { pathToFileURL } from 'node:url'
import { stateDirs } from '@roo/shared/data-dir'
import { withoutLinks } from '@roo/shared/no-links'
import { getToolOutputDir } from '../tool-output-dir'
import {
  type BrowserOutputFileAccess,
  currentBrowserOutputFileAccess,
  noteOutputSource,
} from '../tools/output-file'
import { readWindowsDownloadsDir } from './windows-downloads'

export interface DocumentReadScope {
  /**
   * A read-only session reads only what a tool gave it. Chat turns are never
   * read-only (there is one mode); the scope stays for read-only callers.
   */
  readOnly: boolean
  /** The workspace folder the user selected, if any. */
  workspaceDir?: string
}

export type DocumentReadRoot = 'tool-output' | 'workspace' | 'downloads'

export interface ReadableDocumentPath {
  path: string
  root: DocumentReadRoot
  size: number
  mtimeMs: number
}

/** Keyed by the session's grant object, so the scope dies with the session. */
const scopes = new WeakMap<BrowserOutputFileAccess, DocumentReadScope>()

/** Records the mode and workspace for the agent session that owns `access`. */
export function setDocumentReadScope(
  access: BrowserOutputFileAccess | undefined,
  scope: DocumentReadScope,
): void {
  if (access) scopes.set(access, { ...scope })
}

/** Which platform this is and how to ask Windows; tests put stand-ins here. */
export const downloadsLookup = {
  platform: process.platform,
  windowsFolder: readWindowsDownloadsDir,
}

/**
 * The browser's default download folder. Chromium uses ~/Downloads on macOS
 * and Linux; on Windows it is wherever the user moved that folder to.
 */
export async function getDownloadsDir(): Promise<string> {
  const moved =
    downloadsLookup.platform === 'win32'
      ? await downloadsLookup.windowsFolder()
      : undefined
  return moved ?? resolve(homedir(), 'Downloads')
}

export function isPathInside(root: string, candidate: string): boolean {
  const rel = relative(root, candidate)
  if (rel === '') return true
  return (
    rel !== '..' &&
    !rel.startsWith('../') &&
    !rel.startsWith('..\\') &&
    !isAbsolute(rel) &&
    !win32.isAbsolute(rel)
  )
}

/**
 * True for a Windows path on a network share other than the one that holds
 * the output folder. Looking such a path up makes Windows connect to that
 * computer, so it is refused before realpath.
 */
export function isOtherShare(path: string, outputRoot: string): boolean {
  const { root } = win32.parse(win32.resolve(path))
  return (
    root.startsWith('\\\\') &&
    root.toLowerCase() !==
      win32.parse(win32.resolve(outputRoot)).root.toLowerCase()
  )
}

/** For a file in the tool output folder that another conversation made. */
export const OTHER_CONVERSATION =
  'This output file was not produced in this conversation. Only files returned to you by a tool in this session can be read.'

async function canonical(path: string): Promise<string> {
  return await realpath(path).catch(() => resolve(path))
}

/**
 * Resolves `inputPath` to a canonical file path the current caller may read,
 * or throws an error whose message tells the model what it may read instead.
 */
export async function resolveReadableDocumentPath(
  inputPath: string,
  access:
    | BrowserOutputFileAccess
    | undefined = currentBrowserOutputFileAccess(),
  options: { downloadsDir?: string } = {},
): Promise<ReadableDocumentPath> {
  const scope = access ? scopes.get(access) : undefined
  const fullAccess = Boolean(access && scope && !scope.readOnly)
  const trimmed = inputPath.trim()
  if (!trimmed) throw new Error('Provide a file path.')

  let candidate: string
  if (
    trimmed === '~' ||
    trimmed.startsWith('~/') ||
    trimmed.startsWith('~\\')
  ) {
    candidate = resolve(homedir(), trimmed.slice(2))
  } else if (isAbsolute(trimmed) || win32.isAbsolute(trimmed)) {
    candidate = resolve(trimmed)
  } else if (fullAccess && scope?.workspaceDir) {
    candidate = resolve(scope.workspaceDir, trimmed)
  } else {
    throw new Error(
      'Path must be absolute (for example a path returned by `download` or another tool).',
    )
  }

  let path: string
  try {
    path = await realpath(candidate)
  } catch {
    throw new Error(`File not found: ${trimmed}`)
  }
  const info = await stat(path)
  if (!info.isFile()) throw new Error(`Not a file: ${trimmed}`)
  const found = (root: DocumentReadRoot): ReadableDocumentPath => {
    noteOutputSource(pathToFileURL(path).href)
    return { path, root, size: info.size, mtimeMs: info.mtimeMs }
  }

  const outputRoot = await getToolOutputDir()
  if (isPathInside(outputRoot, path)) {
    if (!access || access.paths.has(path) || access.paths.has(candidate)) {
      return found('tool-output')
    }
    throw new Error(OTHER_CONVERSATION)
  }
  for (const stateDir of stateDirs()) {
    if (isPathInside(await canonical(stateDir), path)) {
      throw new Error('Roo application state cannot be read.')
    }
  }

  if (!fullAccess) {
    throw new Error(
      scope?.readOnly
        ? 'This read-only session can only read files a tool returned in this conversation.'
        : 'Only files a tool returned in this conversation can be read.',
    )
  }
  if (
    scope?.workspaceDir &&
    isPathInside(await canonical(scope.workspaceDir), path)
  ) {
    return found('workspace')
  }
  const downloadsDir = options.downloadsDir ?? (await getDownloadsDir())
  if (isPathInside(await canonical(downloadsDir), path)) {
    return found('downloads')
  }
  throw new Error(
    `That file is outside the readable locations: files returned by tools in this conversation, ${scope?.workspaceDir ? 'the selected workspace, ' : ''}and the Downloads folder.`,
  )
}

/**
 * Reads the file at a path from resolveReadableDocumentPath(). Such a path
 * holds no links, so one found now was put there after the check: refused.
 */
export async function readDocumentFile(path: string): Promise<Buffer> {
  return await readFile(path, { flag: withoutLinks('r') })
}

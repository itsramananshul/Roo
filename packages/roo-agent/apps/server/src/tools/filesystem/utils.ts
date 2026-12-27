import type { Dirent } from 'node:fs'
import { lstat, readdir, realpath, stat } from 'node:fs/promises'
import { join, relative, resolve } from 'node:path'
import { TOOL_LIMITS } from '@roo/shared/constants/limits'
import { logger } from '../../lib/logger'
import { inFolderWithoutLinks } from './no-links'
import { isPathInside, resolveWorkspaceRoot } from './path-boundary'

const MAX_LINES = 2000
const MAX_BYTES = 50 * 1024
export const GREP_MAX_LINE_LENGTH = 500
export const DEFAULT_GREP_LIMIT = 100
export const DEFAULT_FIND_LIMIT = 1000
export const DEFAULT_LS_LIMIT = 500
export const DEFAULT_BASH_TIMEOUT = 120
export const MAX_GREP_FILE_SIZE = 2 * 1024 * 1024
export const MAX_READ_LINES = TOOL_LIMITS.FILESYSTEM_READ_MAX_LINES
export const MAX_READ_CHARS = TOOL_LIMITS.FILESYSTEM_READ_MAX_CHARS

export {
  isRooStatePath,
  resolveBrowserToolOutputPath,
  resolveWorkspacePath,
  resolveWorkspacePathFromRoot,
  resolveWorkspaceRoot,
  resolveWorkspaceWritePath,
} from './path-boundary'

export interface FilesystemToolResult {
  text: string
  isError?: boolean
  images?: Array<{ data: string; mimeType: string }>
}

export interface TruncationResult {
  content: string
  truncated: boolean
  totalLines: number
  keptLines: number
}

export function truncateHead(
  content: string,
  maxLines = MAX_LINES,
  maxBytes = MAX_BYTES,
): TruncationResult {
  const lines = content.split('\n')
  const totalLines = lines.length
  const kept: string[] = []
  let bytes = 0

  for (const line of lines) {
    const lineBytes = Buffer.byteLength(line, 'utf-8') + 1
    if (kept.length >= maxLines || bytes + lineBytes > maxBytes) {
      return {
        content: kept.join('\n'),
        truncated: true,
        totalLines,
        keptLines: kept.length,
      }
    }
    kept.push(line)
    bytes += lineBytes
  }

  return {
    content: kept.join('\n'),
    truncated: false,
    totalLines,
    keptLines: kept.length,
  }
}

/** The end of `line` in at most `maxBytes`, starting at a whole character. */
function lineTail(line: string, maxBytes: number): string {
  const bytes = Buffer.from(line, 'utf-8')
  let start = Math.max(0, bytes.length - maxBytes)
  while (start < bytes.length && (bytes[start] & 0xc0) === 0x80) start++
  return `[start of this line cut] ${bytes.subarray(start).toString('utf-8')}`
}

export function truncateTail(
  content: string,
  maxLines = MAX_LINES,
  maxBytes = MAX_BYTES,
): TruncationResult {
  const lines = content.split('\n')
  const totalLines = lines.length
  const kept: string[] = []
  let bytes = 0

  for (let i = lines.length - 1; i >= 0; i--) {
    const lineBytes = Buffer.byteLength(lines[i], 'utf-8') + 1
    if (kept.length >= maxLines || bytes + lineBytes > maxBytes) {
      // One line longer than the whole limit (minified JSON, a long list):
      // show its end, or the caller would get no output at all.
      if (kept.length < maxLines && !kept.some(Boolean)) {
        kept.push(lineTail(lines[i], maxBytes - bytes))
      }
      return {
        content: kept.reverse().join('\n'),
        truncated: true,
        totalLines,
        keptLines: kept.length,
      }
    }
    kept.push(lines[i])
    bytes += lineBytes
  }

  return {
    content: kept.reverse().join('\n'),
    truncated: false,
    totalLines,
    keptLines: kept.length,
  }
}

export function truncateLine(
  line: string,
  maxChars = GREP_MAX_LINE_LENGTH,
): string {
  if (line.length <= maxChars) return line
  return `${line.slice(0, maxChars)} [truncated]`
}

/** Truncates a long line keeping the part around `matchIndex` visible. */
export function truncateLineAround(
  line: string,
  matchIndex: number | undefined,
  maxChars = GREP_MAX_LINE_LENGTH,
): string {
  if (line.length <= maxChars) return line
  if (matchIndex === undefined) return truncateLine(line, maxChars)
  const marker = ' [truncated]'
  const budget = Math.max(1, maxChars - marker.length - 4)
  const center = Math.max(0, Math.min(matchIndex, line.length - 1))
  let start = Math.max(0, center - Math.floor(budget / 3))
  const end = Math.min(line.length, start + budget)
  start = Math.max(0, end - budget)
  return `${start > 0 ? '... ' : ''}${line.slice(start, end)}${marker}`
}

const IGNORED_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  'build',
  '.next',
  'coverage',
  '__pycache__',
  '.venv',
  'venv',
  '.tox',
  'target',
  '.gradle',
  '.idea',
  '.vscode',
  '.cache',
  '.turbo',
  '.output',
  '.nuxt',
  '.svelte-kit',
  '.parcel-cache',
  '.angular',
  '.expo',
  '.yarn',
  '.pnp',
])

const BINARY_EXTENSIONS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.bmp',
  '.ico',
  '.woff',
  '.woff2',
  '.ttf',
  '.eot',
  '.otf',
  '.pdf',
  '.doc',
  '.docx',
  '.xls',
  '.xlsx',
  '.ppt',
  '.pptx',
  '.zip',
  '.tar',
  '.gz',
  '.bz2',
  '.rar',
  '.7z',
  '.xz',
  '.exe',
  '.dll',
  '.so',
  '.dylib',
  '.bin',
  '.o',
  '.a',
  '.mp3',
  '.mp4',
  '.avi',
  '.mov',
  '.wav',
  '.flac',
  '.ogg',
  '.sqlite',
  '.db',
  '.wasm',
  '.class',
  '.pyc',
])

export function isBinaryPath(filePath: string): boolean {
  const dot = filePath.lastIndexOf('.')
  if (dot === -1) return false
  return BINARY_EXTENSIONS.has(filePath.slice(dot).toLowerCase())
}

export const IMAGE_EXTENSIONS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.bmp',
  '.svg',
  '.ico',
])

export const IMAGE_MIME_TYPES: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
}

/**
 * Where results of a search in `searchPath` lie in the workspace, to put before
 * each path: the other file tools take paths from the workspace's top folder.
 */
export async function workspacePrefix(
  cwd: string,
  searchPath: string,
): Promise<string> {
  return relative(await resolveWorkspaceRoot(cwd), searchPath)
}

export interface WalkFileEntry {
  path: string
  realPath: string
}

interface WalkFolder {
  /** Where the search shows it, maybe through a link. */
  shown: string
  /** Where it really is. */
  real: string
}

interface WalkState {
  baseDir: string
  onUnreadable?: (path: string) => void
  /** Real folders that were walked already. */
  visited: Set<string>
  /** Linked folders, walked after all others. */
  links: WalkFolder[]
}

/**
 * Walks visible files while preserving both display and canonical read paths.
 * Both folders must be resolved paths: they are not looked up again here, where
 * code in the workspace could have put a link in their place.
 * macOS cannot resolve a file it may not read; `onUnreadable` hears of those.
 *
 * Every real folder is walked once, or links that lead to each other would
 * multiply the results. Links come last, so a file is shown at its own place
 * and through a link only when the walk does not reach it otherwise.
 */
export async function* walkFiles(
  dir: string,
  baseDir: string,
  onUnreadable?: (path: string) => void,
): AsyncGenerator<WalkFileEntry> {
  const links: WalkFolder[] = []
  const state: WalkState = { baseDir, onUnreadable, visited: new Set(), links }
  yield* walkFolder({ shown: dir, real: dir }, state)
  // Walking one link can add more.
  for (const link of links) yield* walkFolder(link, state)
}

async function* walkFolder(
  folder: WalkFolder,
  state: WalkState,
): AsyncGenerator<WalkFileEntry> {
  const { baseDir, onUnreadable, visited, links } = state
  if (visited.has(folder.real)) return
  visited.add(folder.real)
  let entries: Dirent[]
  try {
    entries = await inFolderWithoutLinks(
      folder.real,
      async (path) =>
        (await readdir(path, { withFileTypes: true })) as Dirent[],
    )
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException
    if (code === 'EACCES' || code === 'EPERM')
      onUnreadable?.(relative(baseDir, folder.shown) || '.')
    return
  }

  for (const entry of entries) {
    const name = entry.name as string
    const shown = join(folder.shown, name)
    const real = join(folder.real, name)
    if (entry.isDirectory()) {
      if (IGNORED_DIRS.has(name)) continue
      yield* walkFolder({ shown, real }, state)
    } else if (entry.isFile() || entry.isSymbolicLink()) {
      const canonical = await realpath(real).catch(() => null)
      if (!canonical) {
        // Links stay unreported: where they lead is unknown, maybe outside.
        if (onUnreadable && (await isFileInside(baseDir, folder.shown, name))) {
          onUnreadable(relative(baseDir, shown))
        }
        continue
      }
      if (!isPathInside(baseDir, canonical)) continue
      if (entry.isSymbolicLink()) {
        const target = await stat(canonical).catch(() => null)
        if (target?.isDirectory()) {
          if (!IGNORED_DIRS.has(name)) links.push({ shown, real: canonical })
          continue
        }
      }
      yield {
        path: relative(baseDir, shown),
        realPath: canonical,
      }
    }
  }
}

/**
 * Whether `name` in `dir` is a file, not a link, and `dir` still leads into
 * `root`. False when that cannot be checked.
 */
async function isFileInside(
  root: string,
  dir: string,
  name: string,
): Promise<boolean> {
  try {
    const folder = await realpath(dir)
    if (!isPathInside(root, folder)) return false
    const info = await lstat(join(folder, name))
    return info.isFile() && (await realpath(folder)) === folder
  } catch {
    return false
  }
}

export function toModelOutput({
  output,
}: {
  output: unknown
  toolCallId: string
  input: unknown
}) {
  const result = output as FilesystemToolResult
  if (result.isError) {
    return { type: 'error-text' as const, value: result.text }
  }
  if (result.images?.length) {
    return {
      type: 'content' as const,
      value: [
        { type: 'text' as const, text: result.text },
        ...result.images.map((img) => ({
          type: 'image-data' as const,
          data: img.data,
          mediaType: img.mimeType,
        })),
      ],
    }
  }
  return { type: 'text' as const, value: result.text || 'Success' }
}

/** Runs a filesystem tool, turning a thrown error into an error result the model can read. */
export function runFilesystemTool(
  toolName: string,
  fn: () => Promise<FilesystemToolResult>,
): Promise<FilesystemToolResult> {
  return fn().catch((error) => {
    const errorText = error instanceof Error ? error.message : String(error)
    logger.error('Filesystem tool execution failed', {
      tool: toolName,
      error: errorText,
    })
    return { text: errorText, isError: true }
  })
}

/** The last write of each workspace that is still running or waiting. */
const lastWrites = new Map<string, Promise<unknown>>()

/**
 * Like `runFilesystemTool`, for tools that change files: one at a time per
 * workspace, in the order they were called. A model sends several edits of one
 * file together, and each one reads the file before it writes it, so without a
 * turn the last to finish undoes the others. Calls whose turn comes after the
 * user pressed Stop change nothing.
 */
export function runFilesystemWrite(
  toolName: string,
  cwd: string,
  signal: AbortSignal | undefined,
  fn: () => Promise<FilesystemToolResult>,
): Promise<FilesystemToolResult> {
  const workspace = resolve(cwd)
  const previous = lastWrites.get(workspace) ?? Promise.resolve()
  const result = previous.then(() =>
    signal?.aborted
      ? { text: 'Not done: stopped by the user.', isError: true }
      : runFilesystemTool(toolName, fn),
  )
  lastWrites.set(workspace, result)
  void result.finally(() => {
    if (lastWrites.get(workspace) === result) lastWrites.delete(workspace)
  })
  return result
}

export function stripBom(content: string): {
  content: string
  hasBom: boolean
} {
  if (content.charCodeAt(0) === 0xfeff) {
    return { content: content.slice(1), hasBom: true }
  }
  return { content, hasBom: false }
}

export function detectLineEnding(content: string): '\r\n' | '\r' | '\n' {
  const crlfIdx = content.indexOf('\r\n')
  if (crlfIdx !== -1) return '\r\n'
  // A carriage return on its own ends lines only in very old Mac files; next to
  // "\n" it is a character in the text, as in a saved progress bar.
  if (content.includes('\r') && !content.includes('\n')) return '\r'
  return '\n'
}

export function normalizeToLF(content: string): string {
  return content.replace(/\r\n/g, '\n').replace(/\r/g, '\n')
}

export function restoreLineEndings(
  content: string,
  lineEnding: string,
): string {
  if (lineEnding === '\n') return content
  return content.replace(/\n/g, lineEnding)
}

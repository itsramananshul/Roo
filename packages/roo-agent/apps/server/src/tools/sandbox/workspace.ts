/**
 * Per-conversation sandbox workspaces.
 *
 * Every conversation gets its own scratch directory under the Roo data dir
 * (`<roo dir>/sandbox/<conversation>`). The sandbox_* tools resolve every
 * path against that root and reject traversal and symlink escapes, and on
 * macOS sandbox_exec is additionally confined by the kernel (see exec.ts).
 */

import { createHash } from 'node:crypto'
import type { Dirent } from 'node:fs'
import fs, {
  chmod,
  lstat,
  mkdir,
  open,
  readdir,
  realpath,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises'
import { basename, dirname, join, parse, relative } from 'node:path'
import { decodeText } from '@roo/browser-mcp/documents/text'
import { getDataDir } from '../../lib/data-dir'
import { encodeForFile } from '../filesystem/file-encoding'
import {
  inFolderWithoutLinks,
  makeFolderWithoutLinks,
  withoutLinks,
} from '../filesystem/no-links'
import {
  assertStorableName,
  resolveWorkspacePathFromRoot,
  resolveWorkspaceWritePathFromRoot,
} from '../filesystem/path-boundary'

export const SANDBOX_DIR_NAME = 'sandbox'
const SANDBOX_DIR_MODE = 0o700
export const MAX_SANDBOX_WRITE_BYTES = 10 * 1024 * 1024
export const MAX_SANDBOX_READ_CHARS = 50_000
const MAX_LIST_ENTRIES = 1000

/** Conversation ids become directory names; anything unusual is hashed instead. */
export function sandboxDirName(conversationId: string): string {
  if (/^[A-Za-z0-9_-]{1,100}$/.test(conversationId)) return conversationId
  return createHash('sha256').update(conversationId).digest('hex').slice(0, 32)
}

export function sandboxWorkspacePath(conversationId: string): string {
  return join(getDataDir(), SANDBOX_DIR_NAME, sandboxDirName(conversationId))
}

/** Creates (if needed) and returns the canonical, private workspace root. */
export async function ensureSandboxWorkspace(
  conversationId: string,
): Promise<string> {
  const path = sandboxWorkspacePath(conversationId)
  await mkdir(path, { recursive: true, mode: SANDBOX_DIR_MODE })
  const info = await lstat(path)
  if (!info.isDirectory() || info.isSymbolicLink()) {
    throw new Error('Sandbox workspace must be a real directory.')
  }
  // The conversation's Python may delete this very folder and put a link in
  // its place, even right after the check, but cannot touch the ones above.
  if (process.platform === 'darwin') await fs.lchmod(path, SANDBOX_DIR_MODE)
  else await chmod(path, SANDBOX_DIR_MODE)
  return join(await realpath(dirname(path)), basename(path))
}

/** Removes a conversation's scratch folder, never following a link out of it. */
export async function removeSandboxWorkspace(
  conversationId: string,
): Promise<void> {
  const path = sandboxWorkspacePath(conversationId)
  const info = await lstat(path).catch(() => undefined)
  if (!info) return
  await rm(path, { recursive: true, force: true })
}

/** Overrides workspace-only path resolution (full access); see operations.ts. */
export type SandboxPathResolver = (
  root: string,
  path: string,
) => Promise<string>

export async function sandboxWrite(
  root: string,
  path: string,
  content: string,
  append: boolean,
  resolvePath?: SandboxPathResolver,
): Promise<string> {
  if (Buffer.byteLength(content, 'utf-8') > MAX_SANDBOX_WRITE_BYTES) {
    throw new Error(
      `Content is larger than ${MAX_SANDBOX_WRITE_BYTES / 1024 / 1024} MB.`,
    )
  }
  const resolved = resolvePath
    ? await resolvePath(root, path)
    : await resolveWorkspaceWritePathFromRoot(root, path)
  assertStorableName(parse(resolved).root, resolved)
  // Full access may go anywhere, so there links are followed.
  const followLinks = resolvePath !== undefined
  if (followLinks) await mkdir(dirname(resolved), { recursive: true })
  else await makeFolderWithoutLinks(dirname(resolved))
  const { bytes, note } = await encodeForFile(resolved, content, {
    append,
    followLinks,
    shownPath: path,
  })
  const mode = append ? 'a' : 'w'
  await writeFile(resolved, bytes, {
    flag: followLinks ? mode : withoutLinks(mode),
  })
  const shown = resolvePath ? resolved : relative(root, resolved) || path
  return `${append ? 'Appended' : 'Wrote'} ${bytes.byteLength} bytes to ${shown}${note}`
}

export async function sandboxRead(
  root: string,
  path: string,
  offset = 0,
  maxChars = MAX_SANDBOX_READ_CHARS,
  resolvePath?: SandboxPathResolver,
): Promise<string> {
  const resolved = resolvePath
    ? await resolvePath(root, path)
    : await resolveWorkspacePathFromRoot(root, path)
  const followLinks = resolvePath !== undefined
  const file = await readUnlessFolder(resolved, followLinks)
  if (file.kind === 'folder') {
    throw new Error(`${path} is a directory; use sandbox_list.`)
  }
  if (file.kind === 'binary') {
    return `${path} is a binary file (${file.size} bytes); it cannot be shown as text.`
  }
  const text = file.text
  const start = Math.max(0, Math.min(offset, text.length))
  let end = Math.min(text.length, start + maxChars)
  // Do not end a chunk on the high half of a surrogate pair.
  if (end < text.length && end > start) {
    const last = text.charCodeAt(end - 1)
    if (last >= 0xd800 && last <= 0xdbff) {
      if (end - 1 > start) end--
      else if (text.charCodeAt(end) >= 0xdc00 && text.charCodeAt(end) <= 0xdfff)
        end++
    }
  }
  const slice = text.slice(start, end)
  const next = start + slice.length
  const rest = text.length - next
  return rest > 0
    ? `${slice}\n\n[${rest} more characters; read again with offset=${next}]`
    : slice
}

type ReadableFile =
  | { kind: 'folder' }
  | { kind: 'binary'; size: number }
  | { kind: 'text'; text: string }

/** The file at a resolved path, or that it is a folder or binary. */
async function readUnlessFolder(
  path: string,
  followLinks: boolean,
): Promise<ReadableFile> {
  // Windows does not open folders as files, so there only the name can tell.
  if (followLinks || process.platform === 'win32') {
    if ((await stat(path)).isDirectory()) return { kind: 'folder' }
  }
  const file = await open(path, followLinks ? 'r' : withoutLinks('r'))
  try {
    const info = await file.stat()
    if (info.isDirectory()) return { kind: 'folder' }
    const head = Buffer.alloc(Math.min(8192, info.size))
    let headLength = 0
    while (headLength < head.length) {
      const { bytesRead } = await file.read(
        head,
        headLength,
        head.length - headLength,
        headLength,
      )
      if (bytesRead === 0) break
      headLength += bytesRead
    }
    const prefix = head.subarray(0, headLength)
    // A NUL byte in the first 8 KB is the usual binary-file heuristic, but
    // UTF-16 text (which has a byte order mark) is full of them.
    const utf16 =
      (prefix[0] === 0xff && prefix[1] === 0xfe) ||
      (prefix[0] === 0xfe && prefix[1] === 0xff)
    if (!utf16 && prefix.includes(0)) {
      return { kind: 'binary', size: info.size }
    }
    const bytes = Buffer.allocUnsafe(info.size)
    prefix.copy(bytes, 0)
    let filled = headLength
    while (filled < info.size) {
      const { bytesRead } = await file.read(
        bytes,
        filled,
        info.size - filled,
        filled,
      )
      if (bytesRead === 0) break
      filled += bytesRead
    }
    return { kind: 'text', text: decodeText(bytes.subarray(0, filled)) }
  } finally {
    await file.close()
  }
}

export async function sandboxList(
  root: string,
  path: string,
  recursive: boolean,
  resolvePath?: SandboxPathResolver,
): Promise<string> {
  const resolved = resolvePath
    ? await resolvePath(root, path)
    : await resolveWorkspacePathFromRoot(root, path)
  const lines: string[] = []
  let truncated = false
  const visit = async (dir: string) => {
    // Full access may go anywhere, so there links are followed.
    if (resolvePath) await listFolder(dir, dir)
    else await inFolderWithoutLinks(dir, (folder) => listFolder(dir, folder))
  }
  /** Lists `dir`, reading it under the name `folder`. */
  const listFolder = async (dir: string, folder: string) => {
    const entries = (await readdir(folder, { withFileTypes: true })) as Dirent[]
    entries.sort((a, b) => String(a.name).localeCompare(String(b.name)))
    for (const entry of entries) {
      if (lines.length >= MAX_LIST_ENTRIES) {
        truncated = true
        return
      }
      const full = join(dir, String(entry.name))
      const shown = resolvePath ? full : relative(root, full)
      if (entry.isDirectory()) {
        lines.push(`${shown}/`)
        if (recursive) {
          const at = lines.length - 1
          try {
            await visit(full)
          } catch (error) {
            lines[at] =
              `${shown}/ (could not read: ${error instanceof Error ? error.message : String(error)})`
          }
        }
      } else if (entry.isSymbolicLink()) {
        lines.push(`${shown} -> (symlink)`)
      } else {
        const size = await lstat(join(folder, String(entry.name))).then(
          (info) => info.size,
          () => 0,
        )
        lines.push(`${shown} (${size} bytes)`)
      }
    }
  }
  await visit(resolved)
  if (lines.length === 0) return '(empty)'
  return truncated
    ? `${lines.join('\n')}\n[listing stopped at ${MAX_LIST_ENTRIES} entries]`
    : lines.join('\n')
}

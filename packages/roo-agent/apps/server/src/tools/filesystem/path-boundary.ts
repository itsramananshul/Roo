import { lstat, readlink, realpath } from 'node:fs/promises'
import {
  dirname,
  isAbsolute,
  join,
  parse,
  relative,
  resolve,
  win32,
} from 'node:path'
import { stateDirs } from '@roo/shared/data-dir'
import { getToolOutputDir } from '../../lib/data-dir'

function isAbsoluteInput(inputPath: string): boolean {
  return isAbsolute(inputPath) || win32.isAbsolute(inputPath)
}

export function isPathInside(root: string, candidate: string): boolean {
  const rel = relative(root, candidate)
  const escapesRoot =
    rel === '..' || rel.startsWith('../') || rel.startsWith('..\\')
  return rel === '' || (!escapesRoot && !isAbsoluteInput(rel))
}

export async function isRooStatePath(inputPath: string): Promise<boolean> {
  if (!isAbsoluteInput(inputPath)) return false

  const candidate = resolve(inputPath)
  const realCandidate = await realpath(candidate).catch(() => null)
  for (const dir of stateDirs()) {
    const stateRoot = resolve(dir)
    if (isPathInside(stateRoot, candidate)) return true
    const realStateRoot = await realpath(stateRoot).catch(() => null)
    if (
      realStateRoot &&
      realCandidate &&
      isPathInside(realStateRoot, realCandidate)
    ) {
      return true
    }
  }
  return false
}

function assertRelativeWorkspaceInput(inputPath: string): void {
  if (isAbsoluteInput(inputPath)) {
    throw new Error('Path must be relative to the selected workspace.')
  }
}

function assertAbsoluteRooOutputInput(inputPath: string): void {
  if (!isAbsoluteInput(inputPath)) {
    throw new Error('Path must be an absolute Roo tool output path.')
  }
}

/** The path is well-formed but leads out of the workspace. */
export class OutsideWorkspaceError extends Error {}

function assertInsideWorkspace(root: string, candidate: string): void {
  if (!isPathInside(root, candidate)) {
    throw new OutsideWorkspaceError('Path is outside the selected workspace.')
  }
}

export async function resolveWorkspaceRoot(cwd: string): Promise<string> {
  return await realpath(cwd)
}

/** After this many links macOS gives up on a path, too. */
const MAX_LINKS = 32

/**
 * Where writing to `candidate`, which does not exist yet, would create the
 * file. A link to a missing file counts as missing too, so such links are
 * followed here one by one, the way the system would.
 */
async function resolveMissingPath(
  root: string,
  candidate: string,
): Promise<string> {
  const pending = splitPath(relative(root, candidate))
  const missing: string[] = []
  let folder = root
  let links = 0
  for (let name = pending.shift(); name !== undefined; name = pending.shift()) {
    if (name === '' || name === '.') continue
    if (name === '..') {
      if (missing.length > 0) {
        throw new Error('Path is a link through a folder that does not exist.')
      }
      folder = dirname(folder)
      continue
    }
    const next = join(folder, name)
    const info = missing.length > 0 ? null : await ifPresent(lstat(next))
    if (!info) {
      missing.push(name)
    } else if (info.isSymbolicLink()) {
      links++
      if (links > MAX_LINKS) throw new Error('Path has too many links.')
      const end = await ifPresent(realpath(next))
      if (end !== null) {
        folder = end
        continue
      }
      const target = await readlink(next)
      const start = isAbsolute(target) ? parse(target).root : ''
      if (start) folder = start
      pending.unshift(...splitPath(target.slice(start.length)))
    } else {
      folder = next
    }
  }

  const resolved = join(await realpath(folder), ...missing)
  if (links > 0 && !isPathInside(root, resolved)) {
    throw new OutsideWorkspaceError(
      `Path is a link to ${resolved}, which is outside the selected workspace.`,
    )
  }
  assertInsideWorkspace(root, resolved)
  return resolved
}

function splitPath(path: string): string[] {
  return path.split(process.platform === 'win32' ? /[\\/]/ : '/')
}

async function ifPresent<T>(lookup: Promise<T>): Promise<T | null> {
  try {
    return await lookup
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}

/** Resolves an existing workspace path and rejects traversal or symlink escapes. */
export async function resolveWorkspacePath(
  cwd: string,
  inputPath: string,
): Promise<string> {
  return await resolveWorkspacePathFromRoot(
    await resolveWorkspaceRoot(cwd),
    inputPath,
  )
}

/** Resolves an existing workspace path when the canonical workspace root is already known. */
export async function resolveWorkspacePathFromRoot(
  root: string,
  inputPath: string,
): Promise<string> {
  assertRelativeWorkspaceInput(inputPath)
  const candidate = resolve(root, inputPath)
  assertInsideWorkspace(root, candidate)
  const canonical = await realpath(candidate)
  assertInsideWorkspace(root, canonical)
  return canonical
}

/**
 * Refuses names under which Windows would not keep a normal file, although
 * the write itself succeeds: NUL discards the text, `name:x` is a hidden
 * stream of `name`, and other programs drop a trailing dot or space.
 */
export function assertStorableName(root: string, candidate: string): void {
  if (process.platform !== 'win32') return
  for (const name of relative(root, candidate).split(/[\\/]/)) {
    if (/:|[. ]$|^nul$/i.test(name)) {
      throw new Error(
        `Windows cannot keep a file or folder named "${name}". Choose another name.`,
      )
    }
  }
}

/**
 * Resolves a workspace write target. The result holds no links; write to it
 * with no-links.ts, which refuses one that was put there since.
 */
export async function resolveWorkspaceWritePath(
  cwd: string,
  inputPath: string,
): Promise<string> {
  return await resolveWorkspaceWritePathFromRoot(
    await resolveWorkspaceRoot(cwd),
    inputPath,
  )
}

/** Resolves a write target when the canonical workspace root is already known. */
export async function resolveWorkspaceWritePathFromRoot(
  root: string,
  inputPath: string,
): Promise<string> {
  assertRelativeWorkspaceInput(inputPath)
  const candidate = resolve(root, inputPath)
  assertInsideWorkspace(root, candidate)
  assertStorableName(root, candidate)

  try {
    const canonical = await realpath(candidate)
    assertInsideWorkspace(root, canonical)
    return canonical
  } catch (error) {
    if (!(error instanceof Error) || !('code' in error)) throw error
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  return await resolveMissingPath(root, candidate)
}

/** Resolves a Roo-generated output file without exposing sibling app state. */
export async function resolveBrowserToolOutputPath(
  inputPath: string,
): Promise<string> {
  assertAbsoluteRooOutputInput(inputPath)
  const outputRoot = await getToolOutputDir()
  const candidate = resolve(inputPath)
  const canonical = await realpath(candidate)
  if (!isPathInside(outputRoot, canonical)) {
    throw new Error('Path is outside Roo tool output.')
  }
  return canonical
}

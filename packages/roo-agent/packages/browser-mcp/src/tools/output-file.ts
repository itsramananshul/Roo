import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import { chmod, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  getToolOutputDir,
  TOOL_OUTPUT_FILE_MODE,
  writeToolOutputBinaryFile,
  writeToolOutputFile,
} from '../tool-output-dir'

export interface BrowserOutputFileAccess {
  readonly paths: ReadonlySet<string>
  /** When each of them was made (epoch ms). */
  readonly madeAt: ReadonlyMap<string, number>
  record(path: string): void
}

const outputFileAccessStorage = new AsyncLocalStorage<BrowserOutputFileAccess>()

/** Creates per-agent access state for generated browser output files. */
export function createBrowserOutputFileAccess(): BrowserOutputFileAccess {
  const paths = new Set<string>()
  const madeAt = new Map<string, number>()
  return {
    paths,
    madeAt,
    record(path: string) {
      paths.add(path)
      madeAt.set(path, Date.now())
    },
  }
}

/** Runs browser work while registering generated output files for later readback. */
export function withBrowserOutputFileAccess<T>(
  access: BrowserOutputFileAccess | undefined,
  run: () => T,
): T {
  if (!access) return run()
  return outputFileAccessStorage.run(access, run)
}

/**
 * The output-file grants of the agent whose tool call is running, or
 * undefined for an unleased MCP client. Readers use it to enforce the same
 * "only files returned in this session" rule as filesystem_read.
 */
export function currentBrowserOutputFileAccess():
  | BrowserOutputFileAccess
  | undefined {
  return outputFileAccessStorage.getStore()
}

/** Allows the current agent to read a browser-generated output path later. */
export function recordBrowserOutputFile(path: string): void {
  outputFileAccessStorage.getStore()?.record(path)
}

function sanitizeSegment(value: string): string {
  const sanitized = value.replace(/[^a-z0-9_-]+/gi, '-').replace(/^-+|-+$/g, '')
  return sanitized || 'browser-tool-output'
}

/** Leaves room for a number or unique ending within the 255 bytes a name may have. */
const MAX_NAME_BYTES = 200

/** Names Windows keeps for devices; it refuses them with any extension. */
const WINDOWS_DEVICE = /^(?:con|prn|aux|nul|(?:com|lpt)[0-9¹²³])$/i

/** The file name for a title in any script, without characters a system refuses. */
function documentName(title: string): string {
  const name = title
    .normalize('NFC')
    .replace(/[^\p{L}\p{M}\p{N}_-]+/gu, '-')
    .replace(/^-+|-+$/g, '')
  let kept = ''
  let bytes = 0
  for (const character of name) {
    bytes += Buffer.byteLength(character)
    if (bytes > MAX_NAME_BYTES) break
    kept += character
  }
  if (!kept) return 'document'
  return WINDOWS_DEVICE.test(kept) ? `${kept}-file` : kept
}

function uniqueOutputPath(
  outputDir: string,
  toolName: string,
  extension: string,
): string {
  return join(
    outputDir,
    `${sanitizeSegment(toolName)}-${Date.now()}-${randomUUID()}.${
      sanitizeSegment(extension) || 'txt'
    }`,
  )
}

export async function writeTempToolOutputFile(args: {
  toolName: string
  extension: string
  content: string
}): Promise<string> {
  const outputDir = await getToolOutputDir()
  const filePath = uniqueOutputPath(outputDir, args.toolName, args.extension)
  await writeToolOutputFile(filePath, args.content)
  recordBrowserOutputFile(filePath)
  return filePath
}

export async function writeTempToolOutputBinaryFile(args: {
  toolName: string
  extension: string
  content: Uint8Array
}): Promise<string> {
  const outputDir = await getToolOutputDir()
  const filePath = uniqueOutputPath(outputDir, args.toolName, args.extension)
  await writeToolOutputBinaryFile(filePath, args.content)
  recordBrowserOutputFile(filePath)
  return filePath
}

/** Same-named files numbered -2, -3, ... before a unique ending is used. */
const MAX_NUMBERED_NAMES = 50

/**
 * Writes a user-named deliverable (a document, not a tool dump) into the
 * output directory. The temp-name helpers above exist for caches and captures;
 * a document the user asked for should keep the name they asked for, so
 * collisions get a numeric suffix instead of a UUID.
 */
export async function writeNamedToolOutputFile(args: {
  filename: string
  extension: string
  content: Uint8Array
}): Promise<string> {
  const outputDir = await getToolOutputDir()
  const extension = sanitizeSegment(args.extension) || 'bin'
  const base = documentName(args.filename.replace(/\.[a-z0-9]{1,5}$/i, ''))
  for (let attempt = 1; ; attempt++) {
    // Nothing clears this folder, so a name used every day runs out of
    // numbers one day; the document is still saved then.
    const suffix =
      attempt === 1
        ? ''
        : attempt <= MAX_NUMBERED_NAMES
          ? `-${attempt}`
          : `-${Date.now()}-${randomUUID().slice(0, 8)}`
    const filePath = join(outputDir, `${base}${suffix}.${extension}`)
    try {
      // 'wx' makes the write itself the collision check, so two tools racing
      // for "report.pdf" cannot both win the same name.
      await writeFile(filePath, args.content, {
        flag: 'wx',
        mode: TOOL_OUTPUT_FILE_MODE,
      })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') continue
      throw error
    }
    await chmod(filePath, TOOL_OUTPUT_FILE_MODE)
    recordBrowserOutputFile(filePath)
    return filePath
  }
}

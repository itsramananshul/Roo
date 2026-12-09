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
  record(path: string): void
}

const outputFileAccessStorage = new AsyncLocalStorage<BrowserOutputFileAccess>()

/** Creates per-agent access state for generated browser output files. */
export function createBrowserOutputFileAccess(): BrowserOutputFileAccess {
  const paths = new Set<string>()
  return {
    paths,
    record(path: string) {
      paths.add(path)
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

const MAX_NAMED_ATTEMPTS = 50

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
  const base =
    sanitizeSegment(args.filename.replace(/\.[a-z0-9]{1,5}$/i, '')) ||
    'document'
  for (let attempt = 1; attempt <= MAX_NAMED_ATTEMPTS; attempt++) {
    const name =
      attempt === 1 ? `${base}.${extension}` : `${base}-${attempt}.${extension}`
    const filePath = join(outputDir, name)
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
  throw new Error(`Could not allocate an output file for "${base}".`)
}

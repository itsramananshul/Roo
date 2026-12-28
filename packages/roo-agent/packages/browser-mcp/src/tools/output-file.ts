import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import { chmod, mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  getToolOutputDir,
  TOOL_OUTPUT_DIR_MODE,
  TOOL_OUTPUT_FILE_MODE,
  writeToolOutputBinaryFile,
  writeToolOutputFile,
} from '../tool-output-dir'

export interface BrowserOutputFileAccess {
  readonly paths: ReadonlySet<string>
  /** When each of them was made (epoch ms). */
  readonly madeAt: ReadonlyMap<string, number>
  /**
   * The addresses of what each of them was made from, if that was no website:
   * files on this computer (file:) and Roo's own pages, by the calls that
   * wrote it. A copy of the user's file is still the user's
   * (apps/server/src/lib/page-access).
   */
  readonly madeFrom: ReadonlyMap<string, readonly ReadonlySet<string>[]>
  /** Its own folder inside the output directory; undefined for the shared one. */
  readonly folder?: () => string | undefined
  record(path: string, madeFrom?: ReadonlySet<string>): void
}

interface OutputCall {
  access: BrowserOutputFileAccess
  /** What the call has read so far; its files share this set. */
  sources: Set<string>
}

const outputCallStorage = new AsyncLocalStorage<OutputCall>()

/** Creates per-agent access state for generated browser output files. */
export function createBrowserOutputFileAccess(
  folder?: () => string | undefined,
): BrowserOutputFileAccess {
  const paths = new Set<string>()
  const madeAt = new Map<string, number>()
  const madeFrom = new Map<string, ReadonlySet<string>[]>()
  return {
    paths,
    madeAt,
    madeFrom,
    ...(folder && { folder }),
    record(path: string, sources: ReadonlySet<string> = new Set()) {
      paths.add(path)
      madeAt.set(path, Date.now())
      madeFrom.set(path, [...(madeFrom.get(path) ?? []), sources])
    },
  }
}

/** Runs browser work while registering generated output files for later readback. */
export function withBrowserOutputFileAccess<T>(
  access: BrowserOutputFileAccess | undefined,
  run: () => T,
): T {
  if (!access) return run()
  return outputCallStorage.run({ access, sources: new Set() }, run)
}

/**
 * The output-file grants of the agent whose tool call is running, or
 * undefined for an unleased MCP client. Readers use it to enforce the same
 * "only files returned in this session" rule as filesystem_read.
 */
export function currentBrowserOutputFileAccess():
  | BrowserOutputFileAccess
  | undefined {
  return outputCallStorage.getStore()?.access
}

/** Allows the current agent to read a browser-generated output path later. */
export function recordBrowserOutputFile(path: string): void {
  const call = outputCallStorage.getStore()
  call?.access.record(path, call.sources)
}

/** Stands for whatever a call read that nobody checked (Full access). */
export const UNCHECKED_SOURCE = 'unchecked:'

/**
 * Notes that the running tool call reads `address`: a file: address or one of
 * Roo's own pages. It counts for every file the call makes, earlier ones too.
 */
export function noteOutputSource(address: string): void {
  outputCallStorage.getStore()?.sources.add(address)
}

/**
 * Where the running call saves its working files: the output directory or a
 * folder in it that goes with the chat. What the user asked for is saved in
 * the output directory itself, and stays like a download does.
 */
export async function getToolOutputFolder(): Promise<string> {
  const outputDir = await getToolOutputDir()
  const folder = currentBrowserOutputFileAccess()?.folder?.()
  if (!folder) return outputDir
  const path = join(outputDir, folder)
  await mkdir(path, { recursive: true, mode: TOOL_OUTPUT_DIR_MODE })
  return path
}

function sanitizeSegment(value: string): string {
  const sanitized = value.replace(/[^a-z0-9_-]+/gi, '-').replace(/^-+|-+$/g, '')
  return sanitized || 'browser-tool-output'
}

/** Leaves room for a number or unique ending within the 255 bytes a name may have. */
const MAX_NAME_BYTES = 200

/** Names Windows keeps for devices; it refuses them with any extension. */
const WINDOWS_DEVICE = /^(?:con|prn|aux|nul|(?:com|lpt)[0-9¹²³])$/i

/** Endings a name may carry for its type; the tool's own extension replaces them. */
const TYPED_EXTENSIONS = new Set([
  'csv',
  'doc',
  'docx',
  'htm',
  'html',
  'jpeg',
  'jpg',
  'json',
  'md',
  'odp',
  'ods',
  'odt',
  'pdf',
  'png',
  'ppt',
  'pptx',
  'rtf',
  'tsv',
  'txt',
  'webp',
  'xls',
  'xlsx',
  'xml',
  'zip',
])

/** Drops the name's extension when it is the file's own or a known document type. */
function withoutExtension(filename: string, extension: string): string {
  const match = /\.[a-z0-9]{1,5}$/i.exec(filename)
  if (!match) return filename
  const ending = match[0].slice(1).toLowerCase()
  if (ending === extension.toLowerCase() || TYPED_EXTENSIONS.has(ending)) {
    return filename.slice(0, match.index)
  }
  return filename
}

/** The file name for a title in any script, without characters a system refuses. */
function documentName(title: string): string {
  const name = title
    .normalize('NFC')
    .replace(/[^\p{L}\p{M}\p{N}_.-]+/gu, '-')
    .replace(/^[-.]+|[-.]+$/g, '')
  let kept = ''
  let bytes = 0
  for (const character of name) {
    bytes += Buffer.byteLength(character)
    if (bytes > MAX_NAME_BYTES) break
    kept += character
  }
  kept = kept.replace(/[-.]+$/g, '')
  if (!kept) return 'document'
  const dot = kept.indexOf('.')
  const stem = dot === -1 ? kept : kept.slice(0, dot)
  if (!WINDOWS_DEVICE.test(stem)) return kept
  return `${stem}-file${kept.slice(stem.length)}`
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
  /** The user asked for this file: it stays when the chat is over. */
  forUser?: boolean
}): Promise<string> {
  const outputDir = await (args.forUser
    ? getToolOutputDir()
    : getToolOutputFolder())
  const filePath = uniqueOutputPath(outputDir, args.toolName, args.extension)
  await writeToolOutputFile(filePath, args.content)
  recordBrowserOutputFile(filePath)
  return filePath
}

export async function writeTempToolOutputBinaryFile(args: {
  toolName: string
  extension: string
  content: Uint8Array
  /** The user asked for this file: it stays when the chat is over. */
  forUser?: boolean
}): Promise<string> {
  const outputDir = await (args.forUser
    ? getToolOutputDir()
    : getToolOutputFolder())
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
  const base = documentName(withoutExtension(args.filename, extension))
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

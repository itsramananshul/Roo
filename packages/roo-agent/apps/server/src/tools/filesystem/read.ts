import { isUtf8 } from 'node:buffer'
import { extname } from 'node:path'
import { decodeText } from '@roo/browser-mcp/documents/text'
import { wrapUntrusted } from '@roo/browser-mcp/tools/trust-boundary'
import { type Tool, tool } from 'ai'
import { z } from 'zod/v4'
import { readWithoutLinks, statWithoutLinks } from './no-links'
import {
  type FilesystemToolResult,
  IMAGE_EXTENSIONS,
  IMAGE_MIME_TYPES,
  isRooStatePath,
  MAX_READ_CHARS,
  MAX_READ_LINES,
  resolveBrowserToolOutputPath,
  resolveWorkspacePath,
  runFilesystemTool,
  toModelOutput,
} from './utils'

const TOOL_NAME = 'filesystem_read'
/** Images larger than this are not attached; they are too big for providers. */
const MAX_IMAGE_BYTES = 4 * 1024 * 1024
/** Longer lines are wrapped so one minified line can be paginated. */
const MAX_WRAPPED_LINE_CHARS = 2_000
const WRAPPED_LINE_NOTE =
  '\n\n(Long lines were wrapped into pieces; line numbers count the pieces.)'

export interface ReadToolOptions {
  allowedOutputPaths?: ReadonlySet<string>
  requireAllowedOutputPath?: boolean
}

function createImageResult(
  path: string,
  ext: string,
  buffer: Buffer<ArrayBuffer>,
) {
  const mimeType = IMAGE_MIME_TYPES[ext] || 'application/octet-stream'
  return {
    text: `Image: ${path} (${buffer.byteLength} bytes)`,
    images: [{ data: buffer.toString('base64'), mimeType }],
  }
}

function wrapLongLines(lines: string[]): {
  lines: string[]
  wrapped: boolean
} {
  const out: string[] = []
  let wrapped = false
  for (const line of lines) {
    if (line.length <= MAX_WRAPPED_LINE_CHARS) {
      out.push(line)
      continue
    }
    wrapped = true
    for (let start = 0; start < line.length; ) {
      let end = Math.min(line.length, start + MAX_WRAPPED_LINE_CHARS)
      if (end < line.length) {
        const high = line.charCodeAt(end - 1)
        const low = line.charCodeAt(end)
        if (high >= 0xd800 && high <= 0xdbff && low >= 0xdc00 && low <= 0xdfff)
          end += 1
      }
      out.push(line.slice(start, end))
      start = end
    }
  }
  return { lines: out, wrapped }
}

function getStartIndex(offset?: number): number {
  return offset ? Math.max(0, offset - 1) : 0
}

function getSelectedLines(
  allLines: string[],
  startIdx: number,
  limit?: number,
): string[] {
  if (limit !== undefined && limit <= 0) {
    throw new Error('filesystem_read limit must be greater than 0.')
  }

  if (limit !== undefined && limit > MAX_READ_LINES) {
    throw new Error(
      `filesystem_read accepts at most ${MAX_READ_LINES} lines per call. Retry with a smaller limit.`,
    )
  }

  const remaining = allLines.slice(startIdx)
  if (limit !== undefined && limit < remaining.length) {
    return remaining.slice(0, limit)
  }
  return remaining
}

function validateSelectedRange(selected: string[], startIdx: number): void {
  const startLineNum = startIdx + 1
  const endLineNum = startIdx + selected.length

  if (selected.length > MAX_READ_LINES) {
    throw new Error(
      `Requested lines ${startLineNum}-${endLineNum} exceed the ${MAX_READ_LINES}-line limit for filesystem_read. Retry with offset and limit=${MAX_READ_LINES} or smaller.`,
    )
  }
}

function formatReadResult(args: {
  selected: string[]
  startIdx: number
  totalLines: number
  limit?: number
  cutByChars?: boolean
}): FilesystemToolResult {
  const startLineNum = args.startIdx + 1
  const endLineNum = args.startIdx + args.selected.length
  const width = String(endLineNum).length
  const numbered = args.selected
    .map((line, i) => {
      const num = String(args.startIdx + i + 1).padStart(width)
      return `${num} | ${line}`
    })
    .join('\n')

  let text = numbered
  if (
    (args.limit !== undefined || args.cutByChars) &&
    endLineNum < args.totalLines
  ) {
    text += `\n\n(${args.totalLines - endLineNum} more lines in file. Use offset=${endLineNum + 1} to continue reading.)`
  } else if (args.startIdx > 0) {
    text += `\n\n(Showing lines ${startLineNum}-${endLineNum} of ${args.totalLines})`
  }

  return { text }
}

const NOT_UTF8_NOTE =
  '\n\n(This file is not UTF-8 text, so filesystem_edit cannot change it.)'

const NO_WORKSPACE_READ_ERROR =
  'No workspace selected. filesystem_read can only read Roo-generated tool output files by absolute path.'

function assertAllowedGeneratedOutputPath(
  resolvedPath: string,
  allowedOutputPaths: ReadonlySet<string>,
): void {
  if (!allowedOutputPaths.has(resolvedPath)) {
    throw new Error(
      'filesystem_read can only read Roo-generated tool output files returned in this session.',
    )
  }
}

async function resolveGeneratedOutputPath(
  inputPath: string,
  allowedOutputPaths: ReadonlySet<string>,
): Promise<string> {
  if (!(await isRooStatePath(inputPath))) {
    throw new Error(NO_WORKSPACE_READ_ERROR)
  }
  const resolved = await resolveBrowserToolOutputPath(inputPath)
  assertAllowedGeneratedOutputPath(resolved, allowedOutputPaths)
  return resolved
}

async function resolveReadPath(
  cwd: string | undefined,
  inputPath: string,
  allowedOutputPaths: ReadonlySet<string>,
  requireAllowedOutputPath: boolean,
): Promise<string> {
  if (!cwd)
    return await resolveGeneratedOutputPath(inputPath, allowedOutputPaths)

  try {
    return await resolveWorkspacePath(cwd, inputPath)
  } catch (error) {
    if (error instanceof Error && (await isRooStatePath(inputPath))) {
      if (requireAllowedOutputPath) {
        return await resolveGeneratedOutputPath(inputPath, allowedOutputPaths)
      }
      return await resolveBrowserToolOutputPath(inputPath)
    }
    throw error
  }
}

/** Creates the read tool for workspace files, or generated browser outputs when no workspace exists. */
export function createReadTool(
  cwd?: string,
  options: ReadToolOptions = {},
): Tool {
  const allowedOutputPaths = options.allowedOutputPaths ?? new Set<string>()
  const supportsGeneratedOutputs = Boolean(options.allowedOutputPaths)

  return tool({
    description: cwd
      ? `Read a file from the filesystem. Returns text content with line numbers, or image data for image files. Text reads are limited to ${MAX_READ_LINES} lines and ${MAX_READ_CHARS} characters per call; long lines are wrapped into pieces. Use offset and limit to paginate through large files.${supportsGeneratedOutputs ? ' Also accepts absolute Roo-generated output file paths returned by browser tools.' : ''}`
      : `Read Roo-generated tool output files by absolute path. Returns text content with line numbers, or image data for image files. Text reads are limited to ${MAX_READ_LINES} lines and ${MAX_READ_CHARS} characters per call; long lines are wrapped into pieces. Use offset and limit to paginate through large files.`,
    inputSchema: z.object({
      path: z
        .string()
        .describe(
          cwd
            ? `File path relative to the selected workspace${supportsGeneratedOutputs ? ', or an absolute Roo-generated output path returned by a browser tool' : ''}`
            : 'Absolute Roo-generated tool output path returned by a browser tool',
        ),
      offset: z
        .number()
        .optional()
        .describe('Starting line number (1-indexed)'),
      limit: z
        .number()
        .int()
        .positive()
        .optional()
        .describe('Maximum number of lines to read'),
    }),
    execute: (params) =>
      runFilesystemTool(TOOL_NAME, async () => {
        const resolved = await resolveReadPath(
          cwd,
          params.path,
          allowedOutputPaths,
          options.requireAllowedOutputPath ?? false,
        )
        const ext = extname(resolved).toLowerCase()

        if (IMAGE_EXTENSIONS.has(ext)) {
          const info = await statWithoutLinks(resolved)
          if (info.size === 0) {
            return {
              text: `Image: ${params.path} is empty (0 bytes), so there is no image to attach.`,
              isError: true,
            }
          }
          if (info.size > MAX_IMAGE_BYTES) {
            return {
              text: `Image: ${params.path} is ${info.size} bytes, too large to attach (the limit is ${MAX_IMAGE_BYTES} bytes).`,
              isError: true,
            }
          }
          const buffer = await readWithoutLinks(resolved)
          if (buffer.byteLength === 0) {
            return {
              text: `Image: ${params.path} is empty (0 bytes), so there is no image to attach.`,
              isError: true,
            }
          }
          if (buffer.byteLength > MAX_IMAGE_BYTES) {
            return {
              text: `Image: ${params.path} is ${buffer.byteLength} bytes, too large to attach (the limit is ${MAX_IMAGE_BYTES} bytes).`,
              isError: true,
            }
          }
          return createImageResult(params.path, ext, buffer)
        }

        const bytes = await readWithoutLinks(resolved)
        const utf8 = isUtf8(bytes)
        const content = utf8 ? bytes.toString('utf-8') : decodeText(bytes)
        const wrapped = wrapLongLines(content.split('\n'))
        const allLines = wrapped.lines
        const totalLines = allLines.length

        const startIdx = getStartIndex(params.offset)
        if (startIdx >= totalLines) {
          return {
            text: `File has ${totalLines} lines. Offset ${params.offset} is beyond end of file.`,
          }
        }

        let selected = getSelectedLines(allLines, startIdx, params.limit)
        validateSelectedRange(selected, startIdx)
        let cutByChars = false
        if (selected.length > 0) {
          const width = String(startIdx + selected.length).length
          const budget = MAX_READ_CHARS - 200
          let used = 0
          let kept = 0
          for (const line of selected) {
            const cost = width + 3 + line.length + 1
            if (kept > 0 && used + cost > budget) {
              cutByChars = true
              break
            }
            used += cost
            kept++
          }
          if (kept < selected.length) {
            selected = selected.slice(0, kept)
            cutByChars = true
          }
        }
        const result = formatReadResult({
          selected,
          startIdx,
          totalLines,
          limit: params.limit,
          ...(cutByChars && { cutByChars }),
        })
        const wrapNote = wrapped.wrapped ? WRAPPED_LINE_NOTE : ''
        if (!cwd) {
          return {
            ...result,
            text: wrapUntrusted(result.text + wrapNote, params.path),
          }
        }
        const text = result.text + wrapNote + (utf8 ? '' : NOT_UTF8_NOTE)
        return { ...result, text }
      }),
    toModelOutput,
  })
}

import { isUtf8 } from 'node:buffer'
import { open, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { decodeText } from '@roo/browser-mcp/documents/text'
import { type Tool, tool } from 'ai'
import { z } from 'zod/v4'
import { LONG_LINE_LENGTH, LongLineSearch } from './long-line-search'
import { withoutLinks } from './no-links'
import {
  DEFAULT_GREP_LIMIT,
  GREP_MAX_LINE_LENGTH,
  isBinaryPath,
  MAX_GREP_FILE_SIZE,
  resolveWorkspacePath,
  runFilesystemTool,
  toModelOutput,
  truncateLine,
  truncateLineAround,
  walkFiles,
  workspacePrefix,
} from './utils'

const TOOL_NAME = 'filesystem_grep'

/** The file is over the size limit; it is named in the result. */
const TOO_LARGE = Symbol('too large')
/** The file could not be opened or read; it is named in the result. */
const UNREADABLE = Symbol('unreadable')
/** How many skipped files are named before the rest are only counted. */
const MAX_SKIPPED_NAMES = 5
/** A file deleted meanwhile, or a link put in its place: nothing to report. */
const NOT_A_FILE_CODES = new Set(['ENOENT', 'ELOOP'])

interface GrepMatch {
  file: string
  lineNum: number
  line: string
  isMatch: boolean
  matchIndex?: number
}

/**
 * Reads grep input from a descriptor that refuses links.
 * Files in another encoding than UTF-8 are decoded and added to `notUtf8`.
 */
async function readGrepFileContent(
  filePath: string,
  maxBytes: number,
  notUtf8: Set<string>,
): Promise<string | typeof TOO_LARGE | typeof UNREADABLE | null> {
  let handle: Awaited<ReturnType<typeof open>>
  try {
    handle = await open(filePath, withoutLinks('r'))
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException
    return NOT_A_FILE_CODES.has(code ?? '') ? null : UNREADABLE
  }

  try {
    const fileStat = await handle.stat()
    if (!fileStat.isFile()) return null
    if (fileStat.size > maxBytes) return TOO_LARGE
    const bytes = await handle.readFile()
    if (!isUtf8(bytes)) notUtf8.add(filePath)
    return decodeText(bytes)
  } catch {
    return UNREADABLE
  } finally {
    await handle.close()
  }
}

function withoutCarriageReturn(line: string): string {
  return line.endsWith('\r') ? line.slice(0, -1) : line
}

/** Names files left out of a search, so "no matches" is not misread. */
function skippedNote(
  skipped: string[],
  reason = `larger than ${MAX_GREP_FILE_SIZE / 1024 / 1024} MB`,
): string {
  return fileNote(`Not searched, ${reason}`, skipped)
}

function fileNote(what: string, files: string[]): string {
  if (files.length === 0) return ''
  const named = files.slice(0, MAX_SKIPPED_NAMES).join(', ')
  const more = files.length - MAX_SKIPPED_NAMES
  return `\n\n(${what}: ${named}${more > 0 ? ` and ${more} more` : ''}.)`
}

/**
 * Looks for the pattern in the file's long lines. `searched` is false when
 * that took too long; then only the other lines count.
 */
async function findLongMatches(
  lines: string[],
  longLines: LongLineSearch,
): Promise<{
  matches: Set<number>
  offsets: Map<number, number>
  searched: boolean
}> {
  const matches = new Set<number>()
  const offsets = new Map<number, number>()
  const candidates: string[] = []
  const indices: number[] = []
  for (const [index, line] of lines.entries()) {
    if (line.length <= LONG_LINE_LENGTH) continue
    for (const candidate of spellings(line)) {
      candidates.push(candidate)
      indices.push(index)
    }
  }
  if (candidates.length === 0) return { matches, offsets, searched: true }
  const found = await longLines.positions(candidates)
  found?.forEach((position, i) => {
    if (position < 0) return
    const lineIndex = indices[i] as number
    if (!matches.has(lineIndex)) {
      matches.add(lineIndex)
      offsets.set(lineIndex, position)
    }
  })
  return { matches, offsets, searched: found !== null }
}

/**
 * With Windows line breaks each line still ends in \r. `foo$` must match
 * without it, and a search for \r itself must still find it.
 */
function spellings(line: string): string[] {
  const bare = withoutCarriageReturn(line)
  return bare === line ? [line] : [bare, line]
}

async function searchFileLines(
  filePath: string,
  lines: string[],
  regex: RegExp,
  context: number,
  maxMatches: number,
  longLines: LongLineSearch,
  tooSlow: string[],
): Promise<GrepMatch[]> {
  const long = await findLongMatches(lines, longLines)
  if (!long.searched) tooSlow.push(filePath)

  const matchIndices: number[] = []
  const matchOffsets = new Map<number, number>(long.offsets)
  for (let i = 0; i < lines.length && matchIndices.length < maxMatches; i++) {
    let shortOffset: number | undefined
    const isMatch =
      lines[i].length > LONG_LINE_LENGTH
        ? long.matches.has(i)
        : spellings(lines[i]).some((line) => {
            regex.lastIndex = 0
            const match = regex.exec(line)
            if (!match) return false
            shortOffset = match.index
            return true
          })
    if (isMatch) {
      matchIndices.push(i)
      if (shortOffset !== undefined) matchOffsets.set(i, shortOffset)
    }
  }

  if (matchIndices.length === 0) return []

  const included = new Set<number>()
  for (const idx of matchIndices) {
    for (
      let i = Math.max(0, idx - context);
      i <= Math.min(lines.length - 1, idx + context);
      i++
    ) {
      included.add(i)
    }
  }

  const matchSet = new Set(matchIndices)
  return [...included]
    .sort((a, b) => a - b)
    .map((i) => ({
      file: filePath,
      lineNum: i + 1,
      line: withoutCarriageReturn(lines[i]),
      isMatch: matchSet.has(i),
      ...(matchOffsets.has(i) && { matchIndex: matchOffsets.get(i) }),
    }))
}

function formatMatches(matches: GrepMatch[], context: number): string {
  const lines: string[] = []
  let prevFile = ''
  let prevLineNum = -1

  for (const m of matches) {
    if (m.file !== prevFile) {
      if (lines.length > 0) lines.push('')
      prevFile = m.file
      prevLineNum = -1
    }

    if (context > 0 && prevLineNum !== -1 && m.lineNum > prevLineNum + 1) {
      lines.push('--')
    }

    const sep = m.isMatch ? ':' : '-'
    const displayLine =
      m.isMatch && m.matchIndex !== undefined
        ? truncateLineAround(m.line, m.matchIndex, GREP_MAX_LINE_LENGTH)
        : truncateLine(m.line, GREP_MAX_LINE_LENGTH)
    lines.push(`${m.file}${sep}${m.lineNum}${sep}${displayLine}`)
    prevLineNum = m.lineNum
  }

  return lines.join('\n')
}

export function createGrepTool(cwd: string): Tool {
  return tool({
    description:
      'Search file contents using a regular expression. Returns matching lines with file paths, relative to the selected workspace, and line numbers. Searches recursively, skipping binary files and common build directories (node_modules, .git, dist, etc.).',
    inputSchema: z.object({
      pattern: z
        .string()
        .describe(
          'Search pattern (regex by default, or literal string if literal=true)',
        ),
      path: z
        .string()
        .optional()
        .describe(
          'Directory or file to search relative to the selected workspace',
        ),
      glob: z
        .string()
        .optional()
        .describe('Filter files by glob pattern (e.g., "*.ts", "*.{js,jsx}")'),
      ignore_case: z.boolean().optional().describe('Case-insensitive search'),
      literal: z
        .boolean()
        .optional()
        .describe('Treat pattern as a literal string, not regex'),
      context: z
        .number()
        .optional()
        .describe('Lines of context before and after each match'),
      limit: z
        .number()
        .optional()
        .describe(`Maximum matches to return (default: ${DEFAULT_GREP_LIMIT})`),
    }),
    execute: (params, options) =>
      // biome-ignore lint/complexity/noExcessiveCognitiveComplexity: grep tool has many output mode and filtering branches
      runFilesystemTool(TOOL_NAME, async () => {
        const searchPath = await resolveWorkspacePath(cwd, params.path || '.')
        const limit = params.limit || DEFAULT_GREP_LIMIT
        const context = params.context || 0

        const escapedPattern = params.literal
          ? params.pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
          : params.pattern

        let regex: RegExp
        try {
          regex = new RegExp(escapedPattern, params.ignore_case ? 'i' : '')
        } catch (_e) {
          return {
            text: `Invalid regex pattern: ${params.pattern}`,
            isError: true,
          }
        }

        let globMatcher: InstanceType<typeof Bun.Glob> | null = null
        if (params.glob) {
          let effectiveGlob = params.glob
            .normalize('NFC')
            .replace(/^(?:\.\/)+/, '')
          if (!effectiveGlob.includes('/') && !effectiveGlob.includes('**')) {
            effectiveGlob = `**/${effectiveGlob}`
          }
          globMatcher = new Bun.Glob(effectiveGlob)
        }

        let pathStat: Awaited<ReturnType<typeof stat>>
        try {
          pathStat = await stat(searchPath)
        } catch {
          return {
            text: `Path not found: ${params.path || '.'}`,
            isError: true,
          }
        }
        const signal = options?.abortSignal
        using longLines = new LongLineSearch(regex, signal)
        const allMatches: GrepMatch[] = []
        let totalMatchCount = 0
        const skipped: string[] = []
        const unopened: string[] = []
        const notUtf8 = new Set<string>()
        const notEditable: string[] = []
        const tooSlow: string[] = []

        if (pathStat.isFile()) {
          const content = await readGrepFileContent(
            searchPath,
            MAX_GREP_FILE_SIZE,
            notUtf8,
          )
          if (typeof content !== 'string') {
            return {
              text: `Unable to read file: ${params.path || searchPath}`,
              isError: true,
            }
          }
          const lines = content.split('\n')
          const relPath = params.path || searchPath
          const fileMatches = await searchFileLines(
            relPath,
            lines,
            regex,
            context,
            limit,
            longLines,
            tooSlow,
          )
          allMatches.push(...fileMatches)
          totalMatchCount = fileMatches.filter((m) => m.isMatch).length
          if (notUtf8.has(searchPath)) notEditable.push(relPath)
        } else {
          const prefix = await workspacePrefix(cwd, searchPath)
          const isCovered = (path: string) =>
            !isBinaryPath(path) &&
            (!globMatcher ||
              globMatcher.match(path.normalize('NFC')) ||
              globMatcher.match(join(prefix, path).normalize('NFC')))
          const files = walkFiles(searchPath, searchPath, (path) => {
            if (isCovered(path)) unopened.push(join(prefix, path))
          })
          for await (const file of files) {
            if (signal?.aborted) break
            if (!isCovered(file.path)) continue
            const relPath = join(prefix, file.path)

            const content = await readGrepFileContent(
              file.realPath,
              MAX_GREP_FILE_SIZE,
              notUtf8,
            )
            if (content === null) continue
            if (content === TOO_LARGE) {
              skipped.push(relPath)
              continue
            }
            if (content === UNREADABLE) {
              unopened.push(relPath)
              continue
            }

            const lines = content.split('\n')
            const remaining = limit - totalMatchCount
            if (remaining <= 0) break

            const fileMatches = await searchFileLines(
              relPath,
              lines,
              regex,
              context,
              remaining,
              longLines,
              tooSlow,
            )
            const matchCount = fileMatches.filter((m) => m.isMatch).length
            totalMatchCount += matchCount
            if (matchCount > 0 && notUtf8.has(file.realPath)) {
              notEditable.push(relPath)
            }
            allMatches.push(...fileMatches)

            if (totalMatchCount >= limit) break
          }
        }

        const notes =
          skippedNote(skipped) +
          skippedNote(unopened, 'could not be opened') +
          fileNote(
            'Very long lines not searched, this pattern takes too long on them; try a simpler one or literal=true',
            tooSlow,
          )
        if (allMatches.length === 0) {
          return { text: `No matches found.${notes}` }
        }

        let result = formatMatches(allMatches, context)
        if (totalMatchCount >= limit) {
          result += `\n\n(Showing first ${limit} matches. Use limit=${limit * 2} to see more.)`
        }

        result += fileNote(
          'Not UTF-8 text, so filesystem_edit cannot change',
          notEditable,
        )
        return { text: result + notes }
      }),
    toModelOutput,
  })
}

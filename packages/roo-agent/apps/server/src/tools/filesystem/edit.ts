import { type Tool, tool } from 'ai'
import { z } from 'zod/v4'
import { describeOtherEncoding } from './file-encoding'
import { readWithoutLinks, writeWithoutLinks } from './no-links'
import {
  detectLineEnding,
  normalizeToLF,
  resolveWorkspacePath,
  restoreLineEndings,
  runFilesystemWrite,
  stripBom,
  toModelOutput,
} from './utils'

const TOOL_NAME = 'filesystem_edit'

function countOccurrences(content: string, search: string): number {
  let count = 0
  let pos = 0
  while (true) {
    pos = content.indexOf(search, pos)
    if (pos === -1) break
    count++
    pos += search.length
  }
  return count
}

/** A stretch of the file's text, as offsets into it. */
interface Span {
  start: number
  end: number
}

function fuzzyFind(content: string, oldStr: string): Span | null {
  const contentLines = content.split('\n')
  const searchLines = oldStr.split('\n')
  const trimmedSearch = searchLines.map((l) => l.trim())

  let matchCount = 0
  let matchStartLine = -1

  for (let i = 0; i <= contentLines.length - searchLines.length; i++) {
    let allMatch = true
    for (let j = 0; j < searchLines.length; j++) {
      if (contentLines[i + j].trim() !== trimmedSearch[j]) {
        allMatch = false
        break
      }
    }
    if (allMatch) {
      matchCount++
      if (matchCount === 1) matchStartLine = i
    }
  }

  if (matchCount === 0) return null
  if (matchCount > 1) {
    throw new Error(
      `Whitespace-tolerant match found ${matchCount} occurrences. Add more context to make the match unique.`,
    )
  }

  const lengthOf = (lines: string[]) => lines.join('\n').length
  const before = contentLines.slice(0, matchStartLine)
  const matched = contentLines.slice(
    matchStartLine,
    matchStartLine + searchLines.length,
  )
  const start = before.length > 0 ? lengthOf(before) + 1 : 0
  return { start, end: start + lengthOf(matched) }
}

/**
 * Puts `text` in place of `span`, which counts every line break as one
 * character. The rest of the file keeps its own line breaks: a file can mix
 * them, and rewriting them all changed every line for a one-word edit.
 */
function replaceSpan(original: string, span: Span, text: string): string {
  let from = 0
  let to = 0
  let at = 0
  for (let count = 0; count <= span.end; count++) {
    if (count === span.start) from = at
    if (count === span.end) to = at
    at += original.startsWith('\r\n', at) ? 2 : 1
  }
  const replaced = original.slice(from, to)
  const lineEnding = detectLineEnding(
    /[\r\n]/.test(replaced) ? replaced : original,
  )
  return (
    original.slice(0, from) +
    restoreLineEndings(text, lineEnding) +
    original.slice(to)
  )
}

/** Anchors the first line of a loose replacement to the matched line's indentation. */
function reindent(text: string, actualFirstLine: string): string {
  const actualIndent = /^[ \t]*/.exec(actualFirstLine)?.[0] ?? ''
  const lines = text.split('\n')
  const firstLine = lines.find((line) => line.trim() !== '') ?? lines[0] ?? ''
  const newIndent = /^[ \t]*/.exec(firstLine)?.[0] ?? ''
  return lines
    .map((line) => {
      if (line.trim() === '') return ''
      const rest =
        newIndent && line.startsWith(newIndent)
          ? line.slice(newIndent.length)
          : line
      return actualIndent + rest
    })
    .join('\n')
}

function generateDiff(oldStr: string, newStr: string): string {
  const oldLines = oldStr.split('\n')
  const newLines = newStr.split('\n')
  const lines: string[] = []
  for (const line of oldLines) lines.push(`- ${line}`)
  for (const line of newLines) lines.push(`+ ${line}`)
  return lines.join('\n')
}

export function createEditTool(cwd: string): Tool {
  return tool({
    description:
      'Make a targeted edit to a file by replacing an exact string match. The old_string must match exactly one location in the file. If exact match fails, a whitespace-tolerant match is attempted.',
    inputSchema: z.object({
      path: z.string().describe('File path relative to the selected workspace'),
      old_string: z.string().describe('Exact text to find in the file'),
      new_string: z.string().describe('Replacement text'),
    }),
    execute: (params, options) =>
      runFilesystemWrite(TOOL_NAME, cwd, options?.abortSignal, async () => {
        // An empty text matches everywhere, so the search below never ends and
        // takes the whole server with it.
        if (params.old_string === '') {
          return {
            text: 'old_string is empty. Give the text to replace, or use filesystem_write to create a file or replace all of it.',
            isError: true,
          }
        }
        const resolved = await resolveWorkspacePath(cwd, params.path)
        const bytes = await readWithoutLinks(resolved)
        const raw = bytes.toString('utf-8')
        // Reading turns each byte that is not UTF-8 into a replacement mark,
        // and writing would put those marks into the file for good.
        const otherEncoding = describeOtherEncoding(bytes)
        if (otherEncoding) {
          return {
            text: `${params.path} is ${otherEncoding}, not UTF-8, so it was not changed: an edit could destroy its accents and symbols. You can write a new copy as UTF-8 under another name with filesystem_write instead.`,
            isError: true,
          }
        }

        const { content: noBom, hasBom } = stripBom(raw)
        const content = normalizeToLF(noBom)
        const oldNorm = normalizeToLF(params.old_string)
        const newNorm = normalizeToLF(params.new_string)

        if (oldNorm === newNorm) {
          return {
            text: 'old_string and new_string are identical — no change needed.',
            isError: true,
          }
        }

        let span: Span
        let inserted = newNorm
        let removed = oldNorm
        let fuzzy = false
        const exactCount = countOccurrences(content, oldNorm)

        if (exactCount === 1) {
          const start = content.indexOf(oldNorm)
          span = { start, end: start + oldNorm.length }
        } else if (exactCount > 1) {
          return {
            text: `Found ${exactCount} exact occurrences of old_string. Add more surrounding context to make the match unique.`,
            isError: true,
          }
        } else {
          const fuzzyResult = fuzzyFind(content, oldNorm)
          if (fuzzyResult === null) {
            return {
              text: 'old_string not found in file (exact and whitespace-tolerant match both failed).',
              isError: true,
            }
          }
          span = fuzzyResult
          const matched = content.slice(span.start, span.end)
          inserted = reindent(newNorm, matched.split('\n')[0] ?? '')
          removed = matched
          fuzzy = true
        }

        let finalContent = replaceSpan(noBom, span, inserted)
        if (hasBom) finalContent = `\uFEFF${finalContent}`
        await writeWithoutLinks(resolved, finalContent)

        const diff = generateDiff(
          fuzzy ? removed : params.old_string,
          fuzzy ? inserted : params.new_string,
        )
        const loose = fuzzy
          ? ' (whitespace-tolerant match; kept indentation)'
          : ''
        return { text: `Applied edit to ${params.path}${loose}\n\n${diff}` }
      }),
    toModelOutput,
  })
}

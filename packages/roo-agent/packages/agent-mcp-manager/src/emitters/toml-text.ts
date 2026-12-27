import TOML from '@iarna/toml'
import {
  cutLines,
  type Entry,
  type EntryPath,
  insertLines,
  isRecord,
  lineEnd,
  lineStart,
  previousLineEnd,
  type Span,
  splice,
  type TextFormat,
} from './keep'

function skipTomlString(text: string, at: number): number {
  if (text.startsWith('"""', at) || text.startsWith("'''", at)) {
    const quote = text.slice(at, at + 3)
    const end = text.indexOf(quote, at + 3)
    return end < 0 ? text.length : end + 3
  }
  const quote = text[at]
  let i = at + 1
  while (i < text.length) {
    if (quote === '"' && text[i] === '\\') {
      i += 2
      continue
    }
    if (text[i] === quote) return i + 1
    i++
  }
  return text.length
}

function skipBalanced(
  text: string,
  at: number,
  open: string,
  close: string,
): number {
  let depth = 0
  let i = at
  while (i < text.length) {
    const char = text[i]
    if (char === '"' || char === "'") {
      i = skipTomlString(text, i)
      continue
    }
    if (char === '#') {
      const end = text.indexOf('\n', i)
      i = end < 0 ? text.length : end
      continue
    }
    if (char === open) depth++
    if (char === close) {
      depth--
      if (depth === 0) return i + 1
    }
    i++
  }
  return text.length
}

function bareValueKind(token: string): string {
  if (/^(true|false)$/.test(token)) return 'bool'
  if (/^\d{4}-\d{2}-\d{2}/.test(token)) return 'date'
  if (/^[+-]?\d/.test(token)) return 'number'
  return 'other'
}

interface ArrayScan {
  end: number
  kinds: Set<string>
}

function skipArrayGap(text: string, at: number): number {
  let i = at
  while (i < text.length) {
    const char = text[i] ?? ''
    if (/\s/.test(char) || char === ',') {
      i++
      continue
    }
    if (char === '#') {
      const end = text.indexOf('\n', i)
      i = end < 0 ? text.length : end
      continue
    }
    break
  }
  return i
}

function scanArray(text: string, at: number): ArrayScan | null {
  let i = at + 1
  const kinds = new Set<string>()
  while (i < text.length) {
    i = skipArrayGap(text, i)
    if (i >= text.length) return null
    if (text[i] === ']') return { end: i, kinds }
    const start = i
    const char = text[i] ?? ''
    if (char === '"' || char === "'") {
      i = skipTomlString(text, i)
      kinds.add('string')
    } else if (char === '{') {
      i = skipBalanced(text, i, '{', '}')
      kinds.add('table')
    } else if (char === '[') {
      i = skipBalanced(text, i, '[', ']')
      kinds.add('array')
    } else {
      while (i < text.length && !/[\s,\]}#]/.test(text[i] ?? '')) i++
      kinds.add(bareValueKind(text.slice(start, i)))
    }
    if (i === start) return null
  }
  return null
}

function hideMixedArrays(text: string): string {
  let out = ''
  let i = 0
  while (i < text.length) {
    const char = text[i] as string
    if (char === '#') {
      const end = text.indexOf('\n', i)
      const stop = end < 0 ? text.length : end
      out += text.slice(i, stop)
      i = stop
      continue
    }
    if (char === '"' || char === "'") {
      const end = skipTomlString(text, i)
      out += text.slice(i, end)
      i = end
      continue
    }
    if (char === '[') {
      const scan = scanArray(text, i)
      if (scan) {
        const body = text.slice(i + 1, scan.end)
        if (scan.kinds.size > 1) {
          // Blank the contents but keep every newline, so a parse error in
          // the relaxed text still names the line in the file on disk.
          out += `[${body.replace(/[^\r\n]/g, ' ')}]`
        } else {
          // A homogeneous array can hold a mixed array inline, as a value
          // or inside an inline table.
          out += `[${hideMixedArrays(body)}]`
        }
        i = scan.end + 1
        continue
      }
    }
    out += char
    i++
  }
  return out
}

/**
 * Reads a TOML document. Files with a byte order mark and valid TOML 1.0
 * inline arrays of mixed types are accepted; only their value is unused.
 */
export function parseToml(raw: string): Record<string, unknown> {
  // Notepad and Windows PowerShell can save UTF-8 with a byte order mark.
  // Codex reads such a config.toml; @iarna/toml rejects the mark, so drop it.
  const text = raw.replace(/^\uFEFF/, '')
  if (!text.trim()) return {}
  try {
    return TOML.parse(text) as Record<string, unknown>
  } catch (err) {
    const message = (err as { message?: string }).message ?? ''
    // Valid since TOML 1.0, which @iarna/toml does not know yet. Roo edits
    // only its own table, so mixed arrays elsewhere are don't-care values.
    if (message.startsWith('Inline lists must be a single type')) {
      const relaxed = hideMixedArrays(text)
      if (relaxed !== text)
        return TOML.parse(relaxed) as Record<string, unknown>
    }
    throw err
  }
}

/**
 * @iarna/toml reads and prints, but does not say where things are, and its
 * print has no comments. So a small reader finds the lines of an entry in a
 * file that @iarna/toml has already accepted.
 */
export const tomlText: TextFormat = {
  parse: parseToml,

  set(text, path, value, fields) {
    const own = ownStatements(text, path)
    const edits = fields?.flatMap((name) => {
      const span = own.find(
        (s) => s.path.length === 3 && s.path[2] === name,
      )?.value
      if (!span || isRecord(value[name])) return []
      const [offset, end] = span
      const content = JSON.stringify(value[name])
      return [{ offset, length: end - offset, content }]
    })
    return fields && edits?.length === fields.length
      ? splice(text, edits, linesOf(own))
      : append(this.remove(text, path), path, value)
  },

  remove(text, path) {
    const own = linesOf(ownStatements(text, path))
    // With the blank lines between them, but not with what else is there.
    const runs: Span[] = []
    for (const [start, end] of own) {
      const run = runs.at(-1)
      if (run && text.slice(run[1], start).trim() === '') run[1] = end
      else runs.push([start, end])
    }
    const edits = runs.map(([start, end]) =>
      cutLines(text, [withBlankLine(text, start), end]),
    )
    return splice(text, edits, own)
  },
}

function ownStatements(text: string, [block, name]: EntryPath): Statement[] {
  return statementsOf(text).filter(
    ({ path }) => path[0] === block && path[1] === name,
  )
}

function linesOf(statements: Statement[]): Span[] {
  return statements.map(({ lines }) => lines)
}

function append(text: string, path: EntryPath, value: Entry): string {
  const [block, name] = path
  const table = TOML.stringify({ [block]: { [name]: value } } as TOML.JsonMap)
  // One blank line before it, which goes again with the entry.
  return insertLines(text, text.length, text === '' ? table : `\n${table}`)
}

function withBlankLine(text: string, start: number): number {
  const before = previousLineEnd(text, start)
  return before < start && lineStart(text, before) === before ? before : start
}

interface Statement {
  /** With the names of the table it stands in. */
  path: string[]
  lines: Span
  /** Missing for the head of a table. */
  value?: Span
}

const SPACE = /[ \t]*/y
const BETWEEN = /(?:\s|#.*)*/y
const NAME = /[\w-]+|"(?:[^"\\]|\\.)*"|'[^']*'/y
const TEXT =
  /"""(?:[^\\]|\\[\s\S])*?"""{1,3}|'''[\s\S]*?'''{1,3}|"(?:[^"\\]|\\.)*"|'[^']*'/y

function statementsOf(text: string): Statement[] {
  let at = 0
  const take = (pattern: RegExp): string => {
    pattern.lastIndex = at
    const found = pattern.exec(text)?.[0] ?? ''
    at += found.length
    return found
  }
  const takeNames = (): string[] => {
    const names: string[] = []
    do {
      if (names.length > 0) at++
      take(SPACE)
      const name = take(NAME)
      if (!name) throw new Error('no name')
      names.push(
        /^["']/.test(name) ? String(TOML.parse(`v = ${name}`).v) : name,
      )
      take(SPACE)
    } while (text[at] === '.')
    return names
  }
  const takeValue = (): Span => {
    const start = at
    let end = at
    let depth = 0
    while (at < text.length) {
      const char = text[at] ?? ''
      if (depth === 0 && /[#\n]/.test(char)) break
      if (/[\s#]/.test(char)) {
        // Only inside brackets can a value go on behind a line or a comment.
        take(depth > 0 ? BETWEEN : /\s/y)
        continue
      }
      if (/["']/.test(char)) {
        if (!take(TEXT)) throw new Error('no end')
      } else {
        if (/[[{]/.test(char)) depth++
        if (/[\]}]/.test(char)) depth--
        at++
      }
      end = at
    }
    return [start, end]
  }

  const found: Statement[] = []
  let table: string[] = []
  take(BETWEEN)
  while (at < text.length) {
    const start = lineStart(text, at)
    if (text[at] === '[') {
      at += text[at + 1] === '[' ? 2 : 1
      table = takeNames()
      found.push({ path: table, lines: [start, lineEnd(text, at)] })
    } else {
      const names = takeNames()
      if (text[at] !== '=') throw new Error('no value')
      at++
      take(SPACE)
      const value = takeValue()
      const path = [...table, ...names]
      found.push({ path, lines: [start, lineEnd(text, at)], value })
    }
    at = lineEnd(text, at)
    take(BETWEEN)
  }
  return found
}

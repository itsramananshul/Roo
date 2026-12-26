import TOML from '@iarna/toml'
import {
  changedFields,
  cutLines,
  type Entry,
  type EntryPath,
  insertLines,
  lineEnd,
  lineStart,
  previousLineEnd,
  type TextFormat,
} from './keep'

/**
 * @iarna/toml reads and prints, but does not say where things are, and its
 * print has no comments. So a small reader finds the lines of an entry in a
 * file that @iarna/toml has already accepted.
 */
export const tomlText: TextFormat = {
  parse: (text) => TOML.parse(text),

  set(text, path, value) {
    const own = statementsOf(text).filter((s) => isPartOf(s, path))
    if (own.length === 0) return append(text, path, value)
    const fields = new Map<string, Span>()
    for (const { path: at, value: span } of own) {
      if (span) fields.set(at.slice(path.length).join('.'), span)
    }
    const changed = changedFields(
      Object.fromEntries(
        [...fields].map(([name, span]) => [name, readValue(text, span)]),
      ),
      value,
    )
    if (!changed) return append(this.remove(text, path), path, value)
    return changed
      .map((name) => ({ span: fields.get(name) as Span, to: value[name] }))
      .sort((a, b) => b.span[0] - a.span[0])
      .reduce(
        (t, { span, to }) =>
          t.slice(0, span[0]) + JSON.stringify(to) + t.slice(span[1]),
        text,
      )
  },

  remove(text, path) {
    // Statements next to each other go together, with what is between them.
    const runs: Span[] = []
    let isOpen = false
    for (const statement of statementsOf(text)) {
      const isOwn = isPartOf(statement, path)
      const run = runs.at(-1)
      if (isOwn && isOpen && run) run[1] = statement.lines[1]
      else if (isOwn) runs.push([...statement.lines])
      isOpen = isOwn
    }
    // From the last to the first, so that the positions before stay right.
    return runs.reduceRight(
      (t, [start, end]) => cutLines(t, withBlankLine(t, start), end),
      text,
    )
  },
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

type Span = [start: number, end: number]

interface Statement {
  /** With the names of the table it stands in. */
  path: string[]
  lines: Span
  /** Missing for the head of a table. */
  value?: Span
}

function isPartOf({ path }: Statement, [block, name]: EntryPath): boolean {
  return path[0] === block && path[1] === name
}

function readValue(text: string, span: Span): unknown {
  return TOML.parse(`value = ${text.slice(...span)}`).value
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

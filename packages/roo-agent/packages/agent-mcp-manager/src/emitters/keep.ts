import { isDeepStrictEqual } from 'node:util'
import { applyEdits, type Edit } from 'jsonc-parser'

import { McpManagerError } from '../errors'
import type { McpServerSpec } from '../types'
import { type ResolvedShapes, updateEntryValue } from './shape'

/**
 * The settings files belong to the user. Each format changes the text of one
 * entry only. `splice` refuses to cut anything else, comments included, and
 * `editEntry` reads the result back to see that all other settings are the same.
 */
export interface TextFormat {
  /** The whole file as a value. Throws when it cannot be read completely. */
  parse(text: string): unknown
  /** `fields` names what is new in an entry that is there and stays. */
  set(text: string, path: EntryPath, value: Entry, fields?: string[]): string
  remove(text: string, path: EntryPath): string
}

export type Entry = Record<string, unknown>
/** The block that lists the servers, and the name of one server in it. */
export type EntryPath = readonly [block: string, name: string]

/** The message never quotes the file, which can hold keys. */
export class SettingsNotChangedError extends McpManagerError {
  constructor(program: string, reason: string) {
    super(`The settings file of ${program} was not changed: ${reason}`)
    this.name = 'SettingsNotChangedError'
  }
}

/** What `parse` makes of the file, or an error without the parser's words. */
export function readSettings<T>(
  shapes: ResolvedShapes,
  text: string,
  parse: (text: string) => T,
): T {
  // Zero bytes are left when UTF-16 is read as UTF-8. No format allows them.
  if (text.includes('\0')) {
    throw new SettingsNotChangedError(
      shapes.program,
      'it is not UTF-8 text. Save it as UTF-8 and try again.',
    )
  }
  try {
    return parse(text)
  } catch {
    throw new SettingsNotChangedError(
      shapes.program,
      'it has a mistake in it, or something Roo cannot read.',
    )
  }
}

/** `raw` with the entry for `spec`, or without the entry when there is none. */
export function editEntry(
  raw: string,
  shapes: ResolvedShapes,
  name: string,
  spec: McpServerSpec | undefined,
  format: TextFormat,
  switchOn?: boolean,
): string {
  const path: EntryPath = [shapes.topLevelKey, name]
  // Notepad and Windows PowerShell can start a file with a byte order mark.
  const mark = raw.startsWith('\uFEFF') ? '\uFEFF' : ''
  const text = raw.slice(mark.length)
  const current = entryOf(readSettings(shapes, text, format.parse), path)
  const value = spec && updateEntryValue(current, spec, shapes, switchOn)
  if (isDeepStrictEqual(current, value)) return raw
  try {
    const next = change(text, path, value, format)
    // Nobody should be able to connect and then not disconnect.
    if (current === undefined) change(next, path, undefined, format)
    return mark + next
  } catch {
    throw new SettingsNotChangedError(
      shapes.program,
      `Roo cannot edit "${path[0]}" in it without changing other parts of the file.`,
    )
  }
}

function change(
  text: string,
  path: EntryPath,
  value: Entry | undefined,
  format: TextFormat,
): string {
  const before = format.parse(text)
  const next = value
    ? format.set(text, path, value, newFields(entryOf(before, path), value))
    : format.remove(text, path)
  const after = format.parse(next)
  if (
    !isDeepStrictEqual(entryOf(after, path), value) ||
    !isDeepStrictEqual(withoutEntry(after, path), withoutEntry(before, path))
  ) {
    throw new Error('other settings would change')
  }
  return next
}

/** Undefined when the entry has to be written anew. */
function newFields(from: unknown, to: Entry): string[] | undefined {
  if (!isRecord(from)) return undefined
  if (Object.keys(from).some((name) => !Object.hasOwn(to, name))) {
    return undefined
  }
  return Object.keys(to).filter((n) => !isDeepStrictEqual(from[n], to[n]))
}

export type Span = [start: number, end: number]

/**
 * The only way to change a file. Besides what is in `own`, a cut may take
 * blanks and commas with it, so a comment of the user can never go.
 */
export function splice(text: string, edits: Edit[], own: Span[]): string {
  for (const { offset, length } of edits) {
    let at = offset
    let others = ''
    for (const [start, end] of own) {
      if (end <= at || start >= offset + length) continue
      others += text.slice(at, Math.max(at, start))
      at = end
    }
    others += text.slice(at, Math.max(at, offset + length))
    if (/[^\s,]/.test(others)) throw new Error('not only the entry')
  }
  return applyEdits(text, edits)
}

function entryOf(settings: unknown, [block, name]: EntryPath): unknown {
  const servers = isRecord(settings) ? settings[block] : undefined
  return isRecord(servers) && Object.hasOwn(servers, name)
    ? servers[name]
    : undefined
}

/** An empty file, an empty block and no block all mean "no servers". */
function withoutEntry(settings: unknown, [block, name]: EntryPath): unknown {
  if (!isRecord(settings)) return settings ?? {}
  const { [block]: servers, ...rest } = settings
  if (servers === undefined || servers === null) return rest
  if (!isRecord(servers)) return settings
  const { [name]: _, ...others } = servers
  return Object.keys(others).length > 0 ? { ...rest, [block]: others } : rest
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function lineStart(text: string, at: number): number {
  return text.lastIndexOf('\n', at - 1) + 1
}

/** Just past the line end, or the end of the text. */
export function lineEnd(text: string, at: number): number {
  const end = text.indexOf('\n', at)
  return end < 0 ? text.length : end + 1
}

/** Where the line end before the line at `start` begins. */
export function previousLineEnd(text: string, start: number): number {
  if (text[start - 1] !== '\n') return start
  return text[start - 2] === '\r' ? start - 2 : start - 1
}

export function indentAt(text: string, at: number): string {
  return /^[ \t]*/.exec(text.slice(lineStart(text, at), at))?.[0] ?? ''
}

export function lineBreakOf(text: string): string {
  return /\r?\n/.exec(text)?.[0] ?? '\n'
}

/** Insert whole lines at the start of a line, or after an unfinished one. */
export function insertLines(text: string, at: number, block: string): string {
  const eol = lineBreakOf(text)
  const lines = block.trimEnd().split('\n').join(eol)
  const isUnfinished = at > 0 && text[at - 1] !== '\n'
  const content = isUnfinished ? eol + lines : lines + eol
  return splice(text, [{ offset: at, length: 0, content }], [])
}

/** Cut whole lines; the reverse of `insertLines`. */
export function cutLines(text: string, [start, end]: Span): Edit {
  const isUnfinished = end === text.length && text[end - 1] !== '\n'
  const offset = isUnfinished ? previousLineEnd(text, start) : start
  return { offset, length: end - offset, content: '' }
}

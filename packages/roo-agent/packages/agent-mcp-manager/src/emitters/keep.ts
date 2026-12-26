import { isDeepStrictEqual } from 'node:util'

import { McpManagerError } from '../errors'
import type { ResolvedShapes } from './shape'

/**
 * The settings files belong to the user. Each format changes the text of one
 * entry only; `editEntry` then reads the result back and refuses it when
 * anything else in the file would have changed with it.
 */
export interface TextFormat {
  /** The whole file as a value. Throws when it cannot be read completely. */
  parse(text: string): unknown
  set(text: string, path: EntryPath, value: Entry): string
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

/** `raw` with the entry set to `value`, or without it when there is none. */
export function editEntry(
  raw: string,
  shapes: ResolvedShapes,
  name: string,
  value: Entry | undefined,
  format: TextFormat,
): string {
  const path: EntryPath = [shapes.topLevelKey, name]
  // Notepad and Windows PowerShell can start a file with a byte order mark.
  const mark = raw.startsWith('\uFEFF') ? '\uFEFF' : ''
  const text = raw.slice(mark.length)
  const before = readSettings(shapes, text, format.parse)
  if (isDeepStrictEqual(entryOf(before, path), value)) return raw
  try {
    const next = value
      ? format.set(text, path, value)
      : format.remove(text, path)
    const after = format.parse(next)
    if (
      isDeepStrictEqual(entryOf(after, path), value) &&
      isDeepStrictEqual(withoutEntry(after, path), withoutEntry(before, path))
    ) {
      return mark + next
    }
  } catch {
    // The same answer: this file is written in a way we cannot edit.
  }
  throw new SettingsNotChangedError(
    shapes.program,
    `Roo cannot edit "${path[0]}" in it without changing other parts of the file.`,
  )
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * The fields to change when `from` and `to` differ only in simple values, as
 * after a new port. Null when the entry has to be written anew.
 */
export function changedFields(from: unknown, to: Entry): string[] | null {
  if (!isRecord(from)) return null
  const names = Object.keys(to)
  if (names.length !== Object.keys(from).length) return null
  const changed = names.filter((n) => !isDeepStrictEqual(from[n], to[n]))
  const isSimple = (value: unknown) =>
    typeof value === 'string' || typeof value === 'boolean'
  return changed.every((n) => isSimple(from[n]) && isSimple(to[n]))
    ? changed
    : null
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
  const added = isUnfinished ? eol + lines : lines + eol
  return text.slice(0, at) + added + text.slice(at)
}

/** Cut whole lines; the reverse of `insertLines`. */
export function cutLines(text: string, start: number, end: number): string {
  const isUnfinished = end === text.length && text[end - 1] !== '\n'
  const from = isUnfinished ? previousLineEnd(text, start) : start
  return text.slice(0, from) + text.slice(end)
}

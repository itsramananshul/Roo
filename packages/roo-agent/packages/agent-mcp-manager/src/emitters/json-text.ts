import {
  type Edit,
  findNodeAtLocation,
  type Node,
  type ParseError,
  parse,
  parseTree,
} from 'jsonc-parser'
import {
  type Entry,
  type EntryPath,
  indentAt,
  lineBreakOf,
  lineStart,
  previousLineEnd,
  type Span,
  splice,
  type TextFormat,
} from './keep'

/** Turns a config into plain JSON of the same length. */
export type Mask = (raw: string) => string

export const noMask: Mask = (raw) => raw

/**
 * OpenCode fills in `{env:NAME}` and `{file:path}` before it reads the JSON,
 * so they may stand anywhere, also without quotes. A number is valid both
 * inside and outside quotes, and the same length keeps every position right.
 * One that is not closed on its line, as in a comment, is no placeholder.
 */
export const maskPlaceholders: Mask = (raw) =>
  raw
    // In OpenCode's order, as a path may hold a name: {file:{env:HOME}/key}.
    .replace(/\{env:[^}\r\n]+\}/g, ones)
    .replace(/\{file:[^}\r\n]+\}/g, ones)

const ones = (found: string) => '1'.repeat(found.length)

/**
 * `modify` of jsonc-parser formats the neighbours of what it changes and drops
 * comments beside a removed entry. So it only finds the places here.
 */
export function jsonText(mask: Mask): TextFormat {
  const edit = (
    raw: string,
    path: EntryPath,
    find: (text: string, root?: Node, own?: Node) => Edit[],
  ): string => {
    const text = mask(raw)
    const root = parseTree(text)
    const own = root && findNodeAtLocation(root, [...path])
    const spans: Span[] = own?.parent ? [[own.parent.offset, end(own)]] : []
    return splice(raw, find(text, root, own), spans)
  }
  return {
    parse(raw) {
      const errors: ParseError[] = []
      const value: unknown = parse(mask(raw), errors, {
        allowTrailingComma: true,
        allowEmptyContent: true,
      })
      if (errors.length > 0) throw new Error('not valid JSON')
      return value
    },
    set(raw, path, value, fields) {
      if (!fields) return edit(raw, path, (text) => setEdits(text, path, value))
      return fields.reduce(
        (next, field) =>
          edit(next, path, (text, root, own) =>
            fieldEdits(text, root, own, field, value[field]),
          ),
        raw,
      )
    },
    remove: (raw, path) => edit(raw, path, (text) => removeEdits(text, path)),
  }
}

function setEdits(text: string, path: EntryPath, value: Entry): Edit[] {
  const root = parseTree(text)
  if (!root) {
    const eol = lineBreakOf(text)
    const isUnfinished = text.trim() !== '' && !text.endsWith('\n')
    const [block, name] = path
    const whole = print({ [block]: { [name]: value } }, '  ', '', eol)
    const content = isUnfinished ? eol + whole : whole
    return [{ offset: text.length, length: 0, content }]
  }
  const own = findNodeAtLocation(root, [...path])
  if (own) return replaceEdits(text, root, own, value)
  const block = findNodeAtLocation(root, [path[0]])
  return block
    ? insertEdits(text, root, block, path[1], value)
    : insertEdits(text, root, root, path[0], { [path[1]]: value })
}

function fieldEdits(
  text: string,
  root: Node | undefined,
  own: Node | undefined,
  field: string,
  value: unknown,
): Edit[] {
  if (!root || !own) throw new Error('no entry')
  const node = findNodeAtLocation(own, [field])
  return node
    ? replaceEdits(text, root, node, value)
    : insertEdits(text, root, own, field, value)
}

function replaceEdits(
  text: string,
  root: Node,
  own: Node,
  value: unknown,
): Edit[] {
  const isOneLine = !text.slice(root.offset, end(root)).includes('\n')
  const content = isOneLine
    ? JSON.stringify(value)
    : print(
        value,
        unitOf(text, root),
        indentAt(text, own.offset),
        lineBreakOf(text),
      )
  return [{ offset: own.offset, length: own.length, content }]
}

function insertEdits(
  text: string,
  root: Node,
  parent: Node,
  name: string,
  value: unknown,
): Edit[] {
  if (parent.type !== 'object') throw new Error('not an object')
  const last = parent.children?.at(-1)
  const comma = last && commaAfter(text, end(last))
  const from =
    comma !== undefined ? comma + 1 : last ? end(last) : parent.offset + 1
  const { at, isLineEnd } = restOfLine(text, from)
  const tail = comma === undefined ? '' : ','
  const key = JSON.stringify(name)
  const isOneLine = !text.slice(root.offset, end(root)).includes('\n')

  let content: string
  if (isOneLine || (last && !isLineEnd)) {
    const gap = /\s/.test(text[parent.offset + 1] ?? '') ? ' ' : ''
    content = `${last ? gap : ''}${key}:${gap}${JSON.stringify(value)}${tail}`
  } else {
    const eol = lineBreakOf(text)
    const unit = unitOf(text, root)
    const outer = indentAt(text, parent.offset)
    const indent = last ? indentAt(text, last.offset) : outer + unit
    content = `${eol}${indent}${key}: ${print(value, unit, indent, eol)}${tail}`
    if (!isLineEnd) content += eol + outer
  }
  if (!last || comma !== undefined) return [{ offset: at, length: 0, content }]
  // The comma goes right behind the last entry, before a comment about it.
  if (at === end(last))
    return [{ offset: at, length: 0, content: `,${content}` }]
  return [
    { offset: end(last), length: 0, content: ',' },
    { offset: at, length: 0, content },
  ]
}

function removeEdits(text: string, path: EntryPath): Edit[] {
  const root = parseTree(text)
  const own = root && findNodeAtLocation(root, [...path])?.parent
  const parent = own?.parent
  if (!own || !parent?.children) return []
  const previous = parent.children[parent.children.indexOf(own) - 1]
  const ownComma = commaAfter(text, end(own))

  const from = own.offset
  if (ownComma !== undefined && text.slice(end(own), ownComma).trim() !== '') {
    // A comment stands between the entry and its comma.
    return [remove(from, end(own)), remove(ownComma, ownComma + 1)]
  }
  const to = ownComma === undefined ? end(own) : ownComma + 1
  const spaces = /^[ \t]*/.exec(text.slice(to))?.[0].length ?? 0
  const isFirstOnLine = text.slice(lineStart(text, from), from).trim() === ''
  const isLastOnLine = /^\r?\n/.test(text.slice(to + spaces))

  let cut: Edit
  if (isFirstOnLine && isLastOnLine) {
    const start = previousLineEnd(text, lineStart(text, from))
    cut = remove(start, to + spaces)
  } else if (ownComma !== undefined || isFirstOnLine) {
    const isOnlyOne = parent.children.length === 1
    cut = remove(from, isOnlyOne ? to : to + spaces)
  } else {
    const gap = previous
      ? (/[ \t]*$/.exec(text.slice(0, from))?.[0].length ?? 0)
      : 0
    cut = remove(from - gap, to)
  }
  if (parent.children.length === 1) {
    const inside = [parent.offset + 1, end(parent) - 1] as const
    const left =
      text.slice(inside[0], cut.offset) + text.slice(end(cut), inside[1])
    if (left.trim() === '') return [remove(...inside)]
  }
  if (ownComma !== undefined || !previous) return [cut]
  const comma = commaAfter(text, end(previous))
  return comma === undefined ? [cut] : [remove(comma, comma + 1), cut]
}

function remove(from: number, to: number): Edit {
  return { offset: from, length: to - from, content: '' }
}

function end(span: { offset: number; length: number }): number {
  return span.offset + span.length
}

const BETWEEN = /(?:\s|\/\/.*|\/\*[\s\S]*?\*\/)*/y
const REST_OF_LINE = /(?:[ \t]|\/\/.*|\/\*[\s\S]*?\*\/)*/y

function lengthOf(pattern: RegExp, text: string, from: number): number {
  pattern.lastIndex = from
  return pattern.exec(text)?.[0].length ?? 0
}

function commaAfter(text: string, from: number): number | undefined {
  const at = from + lengthOf(BETWEEN, text, from)
  return text[at] === ',' ? at : undefined
}

/** Past the comments that follow on the same line. */
function restOfLine(
  text: string,
  from: number,
): { at: number; isLineEnd: boolean } {
  const to = from + lengthOf(REST_OF_LINE, text, from)
  const isLineEnd = /[\r\n]/.test(text[to] ?? '')
  const at = isLineEnd ? to : from + text.slice(from, to).trimEnd().length
  return { at, isLineEnd }
}

/** One step of indentation, as the first setting in the file has it. */
function unitOf(text: string, root: Node): string {
  const first = root.children?.[0]
  return (first && indentAt(text, first.offset)) || '  '
}

function print(
  value: unknown,
  unit: string,
  indent: string,
  eol: string,
): string {
  return JSON.stringify(value, null, unit)
    .split('\n')
    .join(eol + indent)
}

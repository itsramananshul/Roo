import YAML from 'yaml'
import {
  cutLines,
  type Entry,
  insertLines,
  isRecord,
  lineBreakOf,
  lineEnd,
  lineStart,
  type Span,
  splice,
  type TextFormat,
} from './keep'

/**
 * Printing a document again changes quotes, spaces and long lines all over the
 * file. So the parser only finds the places, and the text around them stays.
 */
export const yamlText: TextFormat = {
  parse(raw) {
    return read(raw).toJS()
  },

  set(raw, [block, name], value, fields) {
    const root = read(raw).contents
    if (!root) {
      return insertLines(raw, raw.length, print({ [block]: { [name]: value } }))
    }
    const rootMap = mapOf(root)
    const servers = pairIn(rootMap, block)
    if (!servers) return append(raw, rootMap, { [block]: { [name]: value } })
    if (isEmpty(servers.value)) {
      const entry = print({ [name]: value }, `${indentOf(raw, servers)}  `)
      return insertLines(raw, lineEnd(raw, rangeOf(servers.key)[1]), entry)
    }
    const map = mapOf(servers.value)
    const own = pairIn(map, name)
    if (!own) return append(raw, map, { [name]: value })
    if (!fields?.every((field) => canSet(own, field, value[field]))) {
      return replace(raw, map, own, name, value)
    }
    return fields.reduce((next, field) => {
      const list = pairIn(mapOf(read(next).contents), block)?.value
      const entry = mapOf(pairIn(mapOf(list), name)?.value)
      return setField(next, entry, field, value[field])
    }, raw)
  },

  remove(raw, [block, name]) {
    const servers = pairIn(mapOf(read(raw).contents), block)
    const map = mapOf(servers?.value)
    const own = pairIn(map, name)
    if (!servers || !own) return raw
    if (map.flow) return cutFromBrackets(raw, map, own)
    const lines = linesOf(raw, own)
    const cut = cutLines(raw, lines)
    if (map.items.length > 1) return splice(raw, [cut], [lines])
    const [keyStart, keyEnd] = rangeOf(servers.key)
    const colon = raw.indexOf(':', keyEnd) + 1
    const isAllOfBlock =
      lineEnd(raw, keyEnd) === lines[0] &&
      /^\s*:\s*$/.test(raw.slice(keyEnd, lines[0])) &&
      // An indented comment below could join a text above the block.
      /^\s*$|^(?:\r?\n)*\S/.test(raw.slice(lines[1]))
    if (isAllOfBlock) {
      const all: Span = [linesOf(raw, servers)[0], lines[1]]
      return splice(raw, [cutLines(raw, all)], [[keyStart, colon], lines])
    }
    // A comment is left. Without a value the block would no longer be a list.
    const empty = { offset: colon, length: 0, content: ' {}' }
    return splice(raw, [empty, cut], [lines])
  },
}

function read(raw: string): YAML.Document {
  const doc = YAML.parseDocument(raw)
  if (doc.errors.length > 0) throw new Error('not valid YAML')
  return doc
}

type Pair = YAML.Pair<unknown, unknown>

function mapOf(node: unknown): YAML.YAMLMap {
  if (!YAML.isMap(node)) throw new Error('not a map')
  return node
}

function pairIn(map: YAML.YAMLMap, name: string): Pair | undefined {
  return map.items.find(
    ({ key }) => (YAML.isScalar(key) ? key.value : key) === name,
  )
}

function rangeOf(node: unknown): YAML.Range {
  if (!YAML.isNode(node) || !node.range) throw new Error('no position')
  return node.range
}

function isEmpty(value: unknown): boolean {
  if (value === null) return true
  if (!YAML.isScalar(value) || value.value !== null) return false
  const [start, end] = rangeOf(value)
  return start === end
}

/** What stands before the key on its line, which must be only spaces. */
function indentOf(raw: string, pair: Pair): string {
  const [at] = rangeOf(pair.key)
  const indent = raw.slice(lineStart(raw, at), at)
  if (indent.trim() !== '') throw new Error('not on a line of its own')
  return indent
}

/** The lines of a pair, with a comment behind its last value. */
function linesOf(raw: string, pair: Pair): Span {
  const start = rangeOf(pair.key)[0] - indentOf(raw, pair).length
  let last: unknown = pair
  while (true) {
    if (YAML.isPair(last)) last = last.value ?? last.key
    else if (YAML.isCollection(last) && !last.flow && last.items.length > 0) {
      last = last.items.at(-1)
    } else break
  }
  const end = rangeOf(last)[1]
  // A text block already ends behind its line.
  return [start, raw[end - 1] === '\n' ? end : lineEnd(raw, end)]
}

/** A value on one line can take the place of another; a list or map cannot. */
function canSet(own: Pair, field: string, value: unknown): boolean {
  if (!YAML.isMap(own.value)) return false
  const old = pairIn(own.value, field)
  if (!old) return true
  return YAML.isScalar(old.value) && !Array.isArray(value) && !isRecord(value)
}

function setField(
  raw: string,
  entry: YAML.YAMLMap,
  field: string,
  value: unknown,
): string {
  const node = pairIn(entry, field)?.value
  if (!node) return append(raw, entry, { [field]: value })
  const [start, end] = rangeOf(node)
  const content = printLike(YAML.isScalar(node) ? node.type : null, value)
  const edit = { offset: start, length: end - start, content }
  return splice(raw, [edit], [[start, end]])
}

function append(raw: string, map: YAML.YAMLMap, entry: Entry): string {
  const last = map.items.at(-1)
  if (map.flow) {
    const at = last ? rangeOf(last.value ?? last.key)[1] : rangeOf(map)[0] + 1
    const text = printInBrackets(entry).slice(1, -1).trim()
    const content = last ? `, ${text}` : text
    return splice(raw, [{ offset: at, length: 0, content }], [])
  }
  if (!last) throw new Error('no place for an entry')
  const block = print(entry, indentOf(raw, last))
  return insertLines(raw, linesOf(raw, last)[1], block)
}

function replace(
  raw: string,
  map: YAML.YAMLMap,
  own: Pair,
  name: string,
  value: Entry,
): string {
  if (map.flow) {
    const [start, end] = rangeOf(own.value)
    const content = printInBrackets(value)
    const edit = { offset: start, length: end - start, content }
    return splice(raw, [edit], [[start, end]])
  }
  const [start, end] = linesOf(raw, own)
  const eol = lineBreakOf(raw)
  const block = print({ [name]: value }, indentOf(raw, own)).split('\n')
  const last = raw[end - 1] === '\n' ? eol : ''
  const content = block.join(eol) + last
  const edit = { offset: start, length: end - start, content }
  return splice(raw, [edit], [[start, end]])
}

function cutFromBrackets(raw: string, map: YAML.YAMLMap, own: Pair): string {
  const at = map.items.indexOf(own)
  const spanOf = (pair: Pair) =>
    [rangeOf(pair.key)[0], rangeOf(pair.value ?? pair.key)[1]] as const
  const [start, end] = spanOf(own)
  const before = map.items[at - 1]
  const after = map.items[at + 1]
  // With one comma. `splice` refuses it when a comment is in between.
  const from = before ? spanOf(before)[1] : start
  const to = !before && after ? spanOf(after)[0] : end
  const cut = { offset: from, length: to - from, content: '' }
  return splice(raw, [cut], [[start, end]])
}

function print(value: Entry, indent = ''): string {
  return YAML.stringify(value, { lineWidth: 0 })
    .trimEnd()
    .split('\n')
    .map((line) => indent + line)
    .join('\n')
}

function printInBrackets(value: Entry): string {
  return JSON.stringify(value, null, 1).replace(/\n */g, ' ')
}

function printLike(type: unknown, value: unknown): string {
  const isQuoted =
    type === YAML.Scalar.QUOTE_DOUBLE || type === YAML.Scalar.QUOTE_SINGLE
  return YAML.stringify(value, {
    lineWidth: 0,
    defaultStringType: isQuoted ? type : YAML.Scalar.PLAIN,
  }).trimEnd()
}

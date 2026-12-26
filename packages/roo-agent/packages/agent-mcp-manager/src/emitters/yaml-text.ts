import YAML from 'yaml'
import {
  changedFields,
  cutLines,
  type Entry,
  insertLines,
  lineBreakOf,
  lineEnd,
  lineStart,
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

  set(raw, [block, name], value) {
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
    return replace(raw, map, own, name, value)
  },

  remove(raw, [block, name]) {
    const servers = pairIn(mapOf(read(raw).contents), block)
    const map = mapOf(servers?.value)
    const own = pairIn(map, name)
    if (!servers || !own) return raw
    if (map.flow) return cutFromBrackets(raw, map, own)
    const [start, end] = linesOf(raw, own)
    if (map.items.length > 1) return cutLines(raw, start, end)
    const key = rangeOf(servers.key)
    const isAllOfBlock =
      lineEnd(raw, key[1]) === start &&
      /^\s*:\s*$/.test(raw.slice(key[1], start)) &&
      // An indented comment below could join a text above the block.
      /^\s*$|^(?:\r?\n)*\S/.test(raw.slice(end))
    if (isAllOfBlock) return cutLines(raw, linesOf(raw, servers)[0], end)
    // A comment is left. Without a value the block would no longer be a list.
    const colon = raw.indexOf(':', key[1]) + 1
    const without = cutLines(raw, start, end)
    return `${without.slice(0, colon)} {}${without.slice(colon)}`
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
function linesOf(raw: string, pair: Pair): [start: number, end: number] {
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

function append(raw: string, map: YAML.YAMLMap, entry: Entry): string {
  const last = map.items.at(-1)
  if (map.flow) {
    const at = last ? rangeOf(last.value ?? last.key)[1] : rangeOf(map)[0] + 1
    const text = printInBrackets(entry).slice(1, -1).trim()
    return raw.slice(0, at) + (last ? `, ${text}` : text) + raw.slice(at)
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
  const fields = YAML.isMap(own.value)
    ? changedFields(own.value.toJSON(), value)
    : null
  if (fields) {
    const entry = mapOf(own.value)
    const spans = fields.map((field) => {
      const node = pairIn(entry, field)?.value
      const [start, end] = rangeOf(node)
      const type = YAML.isScalar(node) ? node.type : undefined
      return { start, end, text: printLike(type, value[field]) }
    })
    return spans
      .sort((a, b) => b.start - a.start)
      .reduce((t, s) => t.slice(0, s.start) + s.text + t.slice(s.end), raw)
  }
  if (map.flow) {
    const [start, end] = rangeOf(own.value)
    return raw.slice(0, start) + printInBrackets(value) + raw.slice(end)
  }
  const [start, end] = linesOf(raw, own)
  const eol = lineBreakOf(raw)
  const block = print({ [name]: value }, indentOf(raw, own)).split('\n')
  const last = raw[end - 1] === '\n' ? eol : ''
  return raw.slice(0, start) + block.join(eol) + last + raw.slice(end)
}

function cutFromBrackets(raw: string, map: YAML.YAMLMap, own: Pair): string {
  const at = map.items.indexOf(own)
  const spanOf = (pair: Pair) =>
    [rangeOf(pair.key)[0], rangeOf(pair.value ?? pair.key)[1]] as const
  let [start, end] = spanOf(own)
  const before = map.items[at - 1]
  const after = map.items[at + 1]
  const gap = before
    ? raw.slice(spanOf(before)[1], start)
    : after
      ? raw.slice(end, spanOf(after)[0])
      : ''
  // A comment between the entries would go with the comma.
  if (gap.replace(',', '').trim() !== '') throw new Error('not only a comma')
  if (before) start -= gap.length
  else end += gap.length
  return raw.slice(0, start) + raw.slice(end)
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

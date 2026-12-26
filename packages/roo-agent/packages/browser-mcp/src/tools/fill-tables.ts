/**
 * Labels and values in the rows of a table, whose cells a text separates by
 * tabs: Word and HTML tables, and columns that OCR found. A row may be one
 * label with its value, several of them side by side, or the heading of the
 * rows below. Where a row does not say which it is, it gives nothing: a field
 * that stays empty is better than one with the heading of the next column.
 */

import {
  type ColumnFact,
  columnFacts,
  isTotal,
  listsGoods,
} from './fill-columns'
import { conceptFromText, normalizeLabel } from './fill-concepts'
import { asksPerson, mentionsPerson, ownedFacts } from './fill-row-owners'

export interface RowFact extends ColumnFact {
  /** The value is the end of its line, so it may go on in the next one. */
  last: boolean
}

const LABEL_TEXT = "[A-Za-z][A-Za-z0-9 .'&/()#_-]{0,48}?"
const LABEL = new RegExp(`^${LABEL_TEXT}$`)
/** "First name:" */
const MARKED_LABEL = new RegExp(`^(${LABEL_TEXT})\\s*[:：]$`)
/** "First name: Ada", but not "from 9:30" or a link. */
const LABEL_AND_VALUE = new RegExp(
  `^(?!https?:)(${LABEL_TEXT})\\s*(?:(?<!\\d)[:：]|[:：](?!\\d))\\s*(\\S.*)$`,
  'i',
)
/** Headings of table columns, next to the labels a form can ask for. */
const HEADING =
  /^(?:age|answer|category|class|code|colou?r|contact|cost|course|date|days?|department|details|duration|end|fee|field|grade|hours|id|item|items|kind|level|location|no|number|percentage|place|price|product|qualification|quantity|qty|rate|reason|relation|relationship|remarks?|response|result|score|service|signature|size|skill|start|status|subject|team|time|type|unit|value|year|.* (?:price|cost|date|name|number|no|type))$/

type Cell =
  | { kind: 'empty' | 'text'; text: string }
  /** `sure` with a colon, otherwise a text that names a known detail. */
  | { kind: 'label'; text: string; sure: boolean }
  | { kind: 'both'; text: string; key: string; value: string }

function isKnown(text: string): boolean {
  return conceptFromText(text)?.exact === true
}

function readCell(text: string): Cell {
  if (!text) return { kind: 'empty', text }
  const marked = MARKED_LABEL.exec(text)
  if (marked) return { kind: 'label', text: marked[1], sure: true }
  const both = LABEL_AND_VALUE.exec(text)
  if (both) return { kind: 'both', text, key: both[1], value: both[2] }
  if (LABEL.test(text) && isKnown(text))
    return { kind: 'label', text, sure: false }
  return { kind: 'text', text }
}

/** The cells of a line, or undefined when it is no table row. */
function readRow(line: string): Cell[] | undefined {
  if (!line.includes('\t')) return undefined
  const texts: string[] = []
  for (const raw of line.trimEnd().split('\t')) {
    const text = raw.trim()
    // "Name | : | Ada" and "Name | : Ada": the colon belongs to the label.
    if (/^[:：]/.test(text) && texts.at(-1)) {
      texts[texts.length - 1] += ':'
      if (text.length > 1) texts.push(text.slice(1).trim())
    } else texts.push(text)
  }
  return texts.filter(Boolean).length > 1 ? texts.map(readCell) : undefined
}

const filled = (row: readonly Cell[]) =>
  row.filter((cell) => cell.kind !== 'empty')

const isSure = (cell: Cell) => cell.kind === 'label' && cell.sure

/** Whether a cell reads like the heading of a column. */
const isHeading = (cell: Cell) =>
  cell.kind === 'label' ||
  (cell.kind === 'text' &&
    (HEADING.test(normalizeLabel(cell.text)) || asksPerson(cell.text)))

/** Whether a row starts with a label, as in a table that is a form. */
const startsWithLabel = (row: readonly Cell[]) => filled(row)[0].kind !== 'text'

/** The same with words that are a label in one table and a value in the next. */
const mayStartWithLabel = (row: readonly Cell[]) =>
  startsWithLabel(row) || isHeading(filled(row)[0])

const isAddress = (label: string) =>
  conceptFromText(label)?.concept === 'street-address'

type Pair = ColumnFact

/** "First name: | Ada | Last name: | Lovelace", or "First name: Ada | ...". */
function markedPairs(row: readonly Cell[]): Pair[] {
  const pairs: Pair[] = []
  let open: { key: string; values: string[] } | undefined
  const close = () => {
    if (!open) return
    const { key, values } = open
    // Without a value it may say whom the row is about, see withOwners().
    if (values.length === 0) pairs.push({ key, value: '' })
    else if (values.length === 1 || (values.length > 1 && isAddress(key)))
      pairs.push({ key, value: values.join(', ') })
    open = undefined
  }
  let previous: Cell | undefined
  for (const cell of row) {
    // "Preferred contact: | Email": the value, though it is a label elsewhere.
    const answers = previous?.kind === 'label' && previous.sure
    if (cell.kind === 'both') {
      close()
      pairs.push({ key: cell.key, value: cell.value })
    } else if (cell.kind === 'label' && (cell.sure || !answers)) {
      close()
      open = { key: cell.text, values: [] }
    } else if (cell.kind !== 'empty') {
      if (open) open.values.push(cell.text)
      // "Spouse | First name: | Bob"
      else if (pairs.length === 0 && mentionsPerson(cell.text))
        open = { key: cell.text, values: [] }
    }
    previous = cell
  }
  close()
  return pairs
}

/** The facts of a row that is not a heading, before other people are told apart. */
function rowPairs(row: readonly Cell[]): Pair[] {
  const cells = filled(row)
  const [first, second] = cells
  if (cells.length === 2 && first.kind !== 'both' && LABEL.test(first.text)) {
    if (isSure(second)) return []
    // A heading further down in the table: "Phone | Email".
    if (first.kind === 'label' && !first.sure && isHeading(second)) return []
    // "Applicant | First name: Ada" is about the first name.
    if (second.kind === 'both' && isKnown(second.key))
      return [
        ...(mentionsPerson(first.text) ? [{ key: first.text, value: '' }] : []),
        { key: second.key, value: second.value },
      ]
    // Above the first column of a table stands nothing: " | Q1 | Q2".
    if (first.kind === 'text' && row[0].kind === 'empty') return []
    return [{ key: first.text, value: second.text }]
  }
  if (cells.some((cell) => cell.kind === 'both' || isSure(cell)))
    return markedPairs(row)
  if (first.kind !== 'label') return []
  const others = cells.slice(1)
  if (isAddress(first.text) && !others.some(isHeading))
    return [
      { key: first.text, value: others.map((cell) => cell.text).join(', ') },
    ]
  // "Name | Ada | City | London": labels and values take turns.
  const takesTurns =
    cells.length % 2 === 0 &&
    cells.every((cell, at) => (cell.kind === 'label') === (at % 2 === 0)) &&
    !cells.some((cell, at) => at % 2 === 1 && isHeading(cell))
  return takesTurns
    ? cells.flatMap((cell, at) =>
        at % 2 === 0 ? [{ key: cell.text, value: cells[at + 1].text }] : [],
      )
    : []
}

/** Whether a row holds the headings of the rows `below`, not labels with values. */
function isHeadingRow(
  row: readonly Cell[],
  below: ReadonlyArray<readonly Cell[]>,
): boolean {
  const cells = filled(row)
  if (cells.some((cell) => cell.kind === 'both')) return false
  if (cells.length > 2)
    return (
      cells.filter(isHeading).length * 2 > cells.length &&
      below.length > 0 &&
      !startsWithLabel(below[0])
    )
  // "Preferred contact | Email" is an answer among other labels and answers.
  const [first, second] = cells
  return (
    !(isSure(first) && !isSure(second)) &&
    isHeading(second) &&
    !below.some(startsWithLabel) &&
    (below.length > 0 || first.kind === 'label')
  )
}

/** The only row under a heading as facts; of several, none is the right one. */
function headedPairs(
  heading: readonly Cell[],
  below: ReadonlyArray<readonly Cell[]>,
): Pair[] {
  if (below.length !== 1 || below[0].length > heading.length) return []
  return columnFacts(
    heading.map((cell) => cell.text),
    heading.map((_, at) => below[0][at]?.text ?? ''),
  ).filter(({ key, other }) => other || LABEL.test(key))
}

/** "Emergency contact: | Grace | Phone: | 555": that is Grace's phone. */
function withOwners(pairs: readonly Pair[]): Pair[] {
  const facts = pairs.length > 1 ? ownedFacts(pairs, false) : pairs
  return facts.filter(({ value }) => value)
}

/** The facts of every table row, by its index in `lines`. */
export function tableFacts(
  lines: readonly string[],
): ReadonlyMap<number, readonly RowFact[]> {
  const facts = new Map<number, readonly RowFact[]>()
  const rows = lines.map(readRow)
  const put = (index: number, pairs: readonly Pair[]) => {
    const end = filled(rows[index] ?? []).at(-1)?.text
    facts.set(
      index,
      pairs.map((pair) => ({
        ...pair,
        last: end?.endsWith(pair.value) === true,
      })),
    )
  }
  for (let start = 0; start < rows.length; start++) {
    if (!rows[start]) continue
    let end = start
    while (end < rows.length && rows[end]) end += 1
    const table = rows.slice(start, end) as Cell[][]
    let at = 0
    if (isHeadingRow(table[0], table.slice(1))) {
      const next = table.findIndex((row, i) => i > 0 && mayStartWithLabel(row))
      at = next < 0 ? table.length : next
      const below = table.slice(1, at)
      const goods = listsGoods(table[0].map((cell) => cell.text))
      put(start, [])
      for (const [row, cells] of below.entries()) {
        // Of goods only the last line counts: "Total due | | €1,200.00".
        const pairs = goods
          ? rowPairs(cells).filter(({ key }) => isTotal(key))
          : headedPairs(table[0], below)
        put(start + 1 + row, pairs)
      }
    }
    for (; at < table.length; at++)
      put(start + at, withOwners(rowPairs(table[at])))
    start = end
  }
  return facts
}

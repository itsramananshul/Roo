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
import {
  asksPerson,
  introduces,
  isPersonName,
  isWriter,
  isWritersEmail,
  isWritersName,
  type Known,
  mayBeTitle,
  mentionsOther,
  nameWords,
  ownedFacts,
  somebody,
} from './fill-row-owners'
import { NAME_LINE } from './fill-text-people'

export interface RowFact extends ColumnFact {
  /** The value is the end of its line, so it may go on in the next one. */
  last: boolean
}

const LABEL_TEXT = "[A-Za-z][A-Za-z0-9 .'’&/()#_-]{0,48}?"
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

interface Pair extends ColumnFact {
  /** Says whom the rest of the row is about: "Spouse | Name | Bob Smith". */
  title?: true
}

/** "First name: | Ada | Last name: | Lovelace", or "First name: Ada | ...". */
function markedPairs(row: readonly Cell[]): Pair[] {
  const pairs: Pair[] = []
  let open: { key: string; values: string[]; title?: true } | undefined
  const close = () => {
    if (!open) return
    const { key, values } = open
    // Without a value it may say whom the row is about, see ownedFacts().
    if (values.length === 0)
      pairs.push({ key, value: '', ...(open.title && { title: true }) })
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
      else if (pairs.length === 0 && mentionsOther(cell.text))
        open = { key: cell.text, values: [], title: true }
    }
    previous = cell
  }
  close()
  return pairs
}

const titleOf = (cell: Cell): Pair => ({
  key: cell.text,
  value: '',
  title: true,
})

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
        ...(mentionsOther(first.text) ? [titleOf(first)] : []),
        { key: second.key, value: second.value },
      ]
    // Above the first column of a table stands nothing: " | Q1 | Q2".
    if (first.kind === 'text' && row[0].kind === 'empty') return []
    return [{ key: first.text, value: second.text }]
  }
  if (cells.some((cell) => cell.kind === 'both' || isSure(cell)))
    return markedPairs(row)
  const others = cells.slice(1)
  if (
    first.kind === 'label' &&
    isAddress(first.text) &&
    !others.some(isHeading)
  )
    return [
      { key: first.text, value: others.map((cell) => cell.text).join(', ') },
    ]
  if (takesTurns(cells)) return inTurns(cells)
  // "Spouse | Name | Bob Smith | Phone | 555": the first cell is their title.
  const isTitled = isPersonName(others[0].text)
    ? mayBeTitle(first.text)
    : mentionsOther(first.text)
  return isTitled && isLabelLike(others[0]) && takesTurns(others)
    ? [titleOf(first), ...inTurns(others)]
    : []
}

/** Whether a cell is a label for a known detail, a column or a person. */
const isLabelLike = (cell: Cell) => isHeading(cell) || mentionsOther(cell.text)

/**
 * "Name | Ada | City | London": labels and values take turns. The first label
 * may be a word that nobody foresaw: "Astronaut | Bob Smith | Phone | 555".
 */
const takesTurns = (cells: readonly Cell[]) =>
  cells.length % 2 === 0 &&
  /^\p{L}/u.test(cells[0].text) &&
  cells.every(
    (cell, at) =>
      at === 0 || (at % 2 === 0 ? isLabelLike(cell) : !isHeading(cell)),
  )

const inTurns = (cells: readonly Cell[]): Pair[] =>
  cells.flatMap((cell, at) =>
    at % 2 === 0 ? [{ key: cell.text, value: cells[at + 1].text }] : [],
  )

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

/** Whether a row further down in a table holds nothing but headings. */
const isHeadings = (row: readonly Cell[]) =>
  filled(row).slice(1).every(isHeading) &&
  (filled(row).length > 2 || isLabelLike(filled(row)[0]))

/** The facts of the rows below a heading, by their order. */
function headedRows(
  heading: readonly Cell[],
  below: ReadonlyArray<readonly Cell[]>,
  known: Known,
): Pair[][] {
  // Of goods only the last line counts: "Total due | | €1,200.00".
  return listsGoods(heading.map((cell) => cell.text))
    ? below.map((row) => rowPairs(row).filter(({ key }) => isTotal(key)))
    : headedPairs(heading, below, known)
}

/** The facts of the rows `below` a heading; of several, none is the right one. */
function headedPairs(
  heading: readonly Cell[],
  below: ReadonlyArray<readonly Cell[]>,
  known: Known,
): Pair[][] {
  if (below.length === 0) return []
  const facts = columnFacts(
    heading.map((cell) => cell.text),
    heading.map((_, at) => below[0][at]?.text ?? ''),
    known,
  )
  if (below.length === 1 && below[0].length <= heading.length)
    return [facts.filter(({ key, other }) => other || LABEL.test(key))]
  // In a list of people nobody says which of them is the writer.
  const isTheirs =
    facts.some(({ other }) => other) ||
    heading.some((cell) => isPersonName(cell.text))
  return below.map((row) => (isTheirs ? notOwn(row, known) : []))
}

/** Cells that are not the writer's, whatever they are. */
function notOwn(row: readonly Cell[], known: Known): Pair[] {
  const texts = filled(row).map((cell) => cell.text)
  if (texts.some((text) => isWritersName(text, known))) return []
  const called = texts.filter((text) => !text.includes('@')).flatMap(nameWords)
  return texts
    .filter((text) => !isWritersEmail(text, known, called))
    .map((value) => ({ key: '', value, other: true, unread: true }))
}

/**
 * Whom a row speaks of that does not say what its cells are, as in "Manager |
 * Bob Smith | Tel 555 ..." or "Midwife | Bob Smith | bob@example.com".
 */
function speaksOf(
  row: readonly Cell[],
  /** The first line of the text, or the one under the name in a CV. */
  isTop: boolean,
  known: Known,
): Known['owner'] {
  const texts = filled(row).map((cell) => cell.text)
  if (texts.some((text) => isWritersName(text, known))) return undefined
  const [first, second] = texts
  const label =
    mentionsOther(first) || (!isTop && introduces(first, second))
      ? first
      : !isTop && texts.find(mentionsOther)
  return label ? somebody(label, texts) : undefined
}

/** " | Applicant | Spouse": every column is about a person. */
function holdsPeople(row: readonly Cell[]): boolean {
  const isEmpty = row[0].kind === 'empty'
  return (
    row.some((cell) => mentionsOther(cell.text)) &&
    filled(row).every(
      (cell) =>
        cell.kind !== 'both' &&
        !isSure(cell) &&
        (isWriter(cell.text) ||
          mentionsOther(cell.text) ||
          (isEmpty && !isHeading(cell))),
    )
  )
}

/** What a row holds in the columns of others. */
function otherColumns(
  row: readonly Cell[],
  top: readonly Cell[],
  known: Known,
): Pair[] {
  // A text does not start with the empty first cell.
  const shift = Math.max(0, row.length - top.length)
  return notOwn(
    row.filter((_, at) => !isWriter(top[at - shift]?.text ?? '')),
    known,
  )
}

/** Where a table stands in its text. */
interface Place {
  /** Its first row is the first line. */
  isTop: boolean
  /** The row under the name at the top of a CV. */
  underName: number
}

/** The facts of a row that is no heading, and whom the next one is about. */
function formRow(
  table: ReadonlyArray<readonly Cell[]>,
  at: number,
  place: Place,
  known: Known,
): { pairs: Pair[]; known: Known } {
  const row = table[at]
  const pairs = rowPairs(row)
  if (pairs.length > 0) {
    // "Emergency contact: | Grace | Phone: | 555": that is Grace's phone.
    const owned = ownedFacts(pairs, false, known)
    return {
      pairs: owned.facts.filter(({ value }) => value),
      known: owned.known,
    }
  }
  if (holdsPeople(table[0]))
    return { pairs: otherColumns(row, table[0], known), known }
  // "Ada Lovelace", then "Project manager | London | Tel 555".
  if (at === place.underName) return { pairs: [], known }
  const owner = speaksOf(row, place.isTop && at === 0, known) ?? known.owner
  // An email or phone in it is not the writer's.
  return { pairs: owner ? notOwn(row, known) : [], known: { ...known, owner } }
}

/** The facts of each row of a table. */
function readTable(
  table: ReadonlyArray<readonly Cell[]>,
  place: Place,
  before: Known,
): { rows: Pair[][]; known: Known } {
  const rows: Pair[][] = holdsPeople(table[0]) ? [[]] : []
  let known: Known = { ...before, owner: undefined }
  while (rows.length < table.length) {
    const at = rows.length
    const rest = table.slice(at + 1)
    if (isHeadingRow(table[at], rest) && (at === 0 || isHeadings(table[at]))) {
      const next = rest.findIndex(mayStartWithLabel)
      const below = next < 0 ? rest : rest.slice(0, next)
      rows.push([], ...headedRows(table[at], below, known))
      known = { ...known, owner: undefined }
    } else {
      const row = formRow(table, at, place, known)
      rows.push(row.pairs)
      known = row.known
    }
  }
  return { rows, known }
}

/** The facts of every table row, by its index in `lines`. */
export function tableFacts(
  lines: readonly string[],
): ReadonlyMap<number, readonly RowFact[]> {
  const facts = new Map<number, readonly RowFact[]>()
  const rows = lines.map(readRow)
  const top = lines.findIndex((line) => line.trim())
  const second = lines.findIndex((line, at) => at > top && line.trim())
  const underName = NAME_LINE.test(lines[top] ?? '') ? second : -1
  let known: Known = {}
  for (let start = 0; start < rows.length; start++) {
    if (!rows[start]) continue
    let end = start
    while (end < rows.length && rows[end]) end += 1
    const table = rows.slice(start, end) as Cell[][]
    const place = { isTop: start === top, underName: underName - start }
    const read = readTable(table, place, known)
    known = read.known
    for (const [at, pairs] of read.rows.entries()) {
      const last = filled(table[at]).at(-1)?.text
      facts.set(
        start + at,
        pairs.map((pair) => ({
          ...pair,
          last: last?.endsWith(pair.value) === true,
        })),
      )
    }
    start = end
  }
  return facts
}

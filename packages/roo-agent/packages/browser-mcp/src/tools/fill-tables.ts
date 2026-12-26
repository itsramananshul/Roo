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
import { isCompanyName, isFullName, nameWords } from './fill-names'
import {
  asksPerson,
  companyOwner,
  type FactOwner,
  introduces,
  isAnother,
  isExplicit,
  isPersonName,
  isPlain,
  isWriter,
  isWritersEmail,
  isWritersName,
  type Known,
  mayBeTitle,
  mentionsOther,
  mentionsPerson,
  namesPerson,
  ownedFacts,
  sectionAbout,
  somebody,
  type Writer,
} from './fill-row-owners'
import { hasJob } from './fill-text-people'

export interface RowFact extends ColumnFact {
  /** The value is the end of its line, so it may go on in the next one. */
  last: boolean
}

/** What the tables of a text say. */
export interface TableFacts {
  /** The facts of every table row, by its index in the lines. */
  rows: ReadonlyMap<number, readonly RowFact[]>
  /** The name at the top of a CV, when a table starts with it. */
  name?: string
}

const LABEL_TEXT = "\\p{L}[\\p{L}\\p{M}0-9 .'’&/()#_\\-]{0,48}?"
const LABEL = new RegExp(`^${LABEL_TEXT}$`, 'u')
/** "First name:" */
const MARKED_LABEL = new RegExp(`^(${LABEL_TEXT})\\s*[:：]$`, 'u')
/** "First name: Ada", but not "from 9:30" or a link. */
const LABEL_AND_VALUE = new RegExp(
  `^(?!https?:)(${LABEL_TEXT})\\s*(?:(?<!\\d)[:：]|[:：](?!\\d))\\s*(\\S.*)$`,
  'iu',
)
/** Headings of table columns, next to the labels a form can ask for. */
const HEADING =
  /^(?:age|answer|category|class|code|colou?r|contact|cost|course|date|days?|department|details|duration|end|fee|field|grade|hours|id|item|items|kind|level|location|no|number|percentage|place|price|product|qualification|quantity|qty|rate|reason|relation|relationship|remarks?|response|result|score|service|signature|size|skill|start|status|subject|team|time|type|unit|value|year|.* (?:price|cost|date|name|number|no|type))$/

type Cell = {
  /** Its first line. */
  text: string
  /** All its lines. */
  whole: string
} & (
  | { kind: 'empty' | 'text' }
  /** `sure` with a colon, otherwise a text that names a known detail. */
  | { kind: 'label'; sure: boolean }
  | { kind: 'both'; key: string; value: string }
)

function isKnown(text: string): boolean {
  return conceptFromText(text)?.exact === true
}

/** The lines of a cell (see tables.ts), an address in one. */
const valueFor = (key: string, lines: readonly string[]) =>
  isAddress(key) ? lines.join(', ') : lines[0]

const linesIn = (cell: string) => cell.split('\v').map((line) => line.trim())

function readCell(whole: string): Cell {
  const lines = linesIn(whole)
  const [text, ...more] = lines
  const base = { text, whole }
  if (!text) return { ...base, kind: 'empty' }
  const marked = MARKED_LABEL.exec(text)
  const key = marked?.[1] ?? (LABEL.test(text) && isKnown(text) ? text : '')
  // A form may have the label and its value in one cell, below each other.
  if (key && more.length > 0 && !isLabelText(more[0]))
    return { ...base, kind: 'both', key, value: valueFor(key, more) }
  if (key) return { whole, text: key, kind: 'label', sure: !!marked }
  const both = LABEL_AND_VALUE.exec(text)
  if (both) {
    const value = valueFor(both[1], [both[2], ...more])
    return { ...base, kind: 'both', key: both[1], value }
  }
  return { ...base, kind: 'text' }
}

const isLabelText = (text: string) =>
  MARKED_LABEL.test(text) || LABEL_AND_VALUE.test(text) || isKnown(text)

/** "Email: ...", "City: ..." on the lines of one cell are cells of their own. */
function splitCell(text: string): string[] {
  const lines = text.split('\v')
  const labelled = lines.filter((line) => LABEL_AND_VALUE.test(line.trim()))
  return labelled.length > 1 ? lines.map((line) => line.trim()) : [text]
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
    } else texts.push(...splitCell(text))
  }
  return texts.some(Boolean) ? labelsAbove(texts.map(readCell)) : undefined
}

/** Next to "Phone" above "555 ..." also "Site manager" is above its value. */
function labelsAbove(row: Cell[]): Cell[] {
  const isAbove = ({ kind, whole }: Cell) =>
    kind === 'both' && /^[^:：\v]+:?\s*\v/.test(whole)
  if (!row.some(isAbove)) return row
  return row.map((cell) => {
    const [key, text, ...more] = linesIn(cell.whole)
    return cell.kind === 'text' && text && more.length === 0 && LABEL.test(key)
      ? { ...cell, kind: 'both', key, value: text }
      : cell
  })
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
      if (open) open.values.push(value(cell, open.key))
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
  if (hasEmptyFields(row)) return inTurns([...row, readCell('')])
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
    return [{ key: first.text, value: value(second, first.text) }]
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
  if (!isLabelLike(others[0]) || !takesTurns(others)) return []
  if (isTitled) return [titleOf(first), ...inTurns(others)]
  return isWriter(first.text) ? inTurns(others) : []
}

/** Whether a cell is a label for a known detail, a column or a person. */
const isLabelLike = (cell: Cell) => isHeading(cell) || mentionsOther(cell.text)

const value = (cell: Cell, key: string) =>
  isAddress(key) ? linesIn(cell.whole).join(', ') : cell.text

/**
 * "Name | Ada | City | London": labels and values take turns. The first label
 * may be a word that nobody foresaw: "Astronaut | Bob Smith | Phone | 555".
 */
const takesTurns = (cells: readonly Cell[]) =>
  cells.length % 2 === 0 &&
  /^\p{L}/u.test(cells[0].text) &&
  cells.every(
    (cell, at) =>
      at === 0 ||
      (at % 2 === 0
        ? isLabelLike(cell) ||
          // "City | Leeds | Astronaut | Bob Smith"
          (isFullName(cells[at + 1].text) &&
            introduces(cell.text, cells[at + 1].text))
        : !isHeading(cell)),
  )

/** "City | | Job title | Engineer": the first value is empty. */
const hasEmptyFields = (row: readonly Cell[]) =>
  row.length > 2 &&
  filled(row).length > 1 &&
  (row.length % 2 === 1 || row.some((cell) => cell.kind === 'empty')) &&
  row.every((cell, at) =>
    at % 2 === 0
      ? cell.kind === 'label'
      : // "Name | Relationship | Phone" are headings.
        cell.kind === 'empty' || (cell.kind === 'text' && !isHeading(cell)),
  )

const inTurns = (cells: readonly Cell[]): Pair[] =>
  cells.flatMap((cell, at) =>
    at % 2 === 0 && cells[at + 1]
      ? [{ key: cell.text, value: value(cells[at + 1], cell.text) }]
      : [],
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
  const cells = filled(row).map((cell) => cell.whole)
  if (cells.some((text) => isWritersName(text, known))) return []
  const called = cells.filter((text) => !text.includes('@')).flatMap(nameWords)
  return cells
    .filter((text) => !isWritersEmail(text, known, called))
    .map((value) => ({ key: '', value, other: true, unread: true }))
}

/** Offices whose phone and email stand in many forms. */
const OFFICE =
  /^(?:please )?(?:return|send|submit|post|e?mail)\b.*\b(?:form|application|to)\b|^(?:any )?(?:questions?|queries|enquir\w*|inquir\w*)\b|^(?:contact us|help ?desk|help ?line|support|customer (?:service|support|care)|reception|hotline)$|\b(?:admissions?|registrar\w*|(?:human resources|hr|personnel)) (?:office|department|team)$/i

/** Whether a line speaks for the office or company that a form is for. */
export const isOffice = (text: string) =>
  isCompanyName(text) || OFFICE.test(text.trim().replace(/[:?]+$/, ''))

const companyIn = (row: readonly Cell[]): FactOwner => {
  const [{ text }] = filled(row)
  return { ...companyOwner, name: text }
}

/** "Emergency contact", but not "Nurse", which may be the writer's own job. */
const isNoJob = (text: string) => namesPerson(text) && !hasJob(text)

/** Where a row stands in its text. */
interface Place {
  /** The text names its writer with a label, as a form does. */
  isForm: boolean
  /** In the first lines, where a CV has the job title of its writer. */
  isTop: boolean
}

/**
 * Whom a row speaks of that does not say what its cells are, as in "Manager |
 * Bob Smith | Tel 555 ..." or "Midwife | Bob Smith | bob@example.com".
 */
function speaksOf(
  row: readonly Cell[],
  { isForm, isTop }: Place,
  known: Known,
): Known['owner'] {
  const texts = filled(row).map((cell) => cell.text)
  if (texts.some((text) => isWritersName(text, known))) return undefined
  const [first, second = ''] = texts
  const isOther = isTop && !isForm ? isNoJob : mentionsOther
  const label =
    isOther(first) ||
    isAnother(first, second, known) ||
    ((isForm || (!isTop && isFullName(second))) && introduces(first, second))
      ? first
      : texts.find(isOther)
  return label ? somebody(label, texts) : undefined
}

/** Whether a row starts with a label for the writer: "Contact | 555 ...". */
const isOwnRow = (row: readonly Cell[]) => {
  const [first] = filled(row)
  return isLabelText(first.text) || isWriter(first.text) || isHeading(first)
}

type Column = FactOwner | 'writer' | undefined

/** Above the labels: "Details | Spouse". */
const TITLE_HEADING = /^(?:details?|field|information|item|label|question)s?$/i

const YOU = /^(?:you|yourself|self|me)$/i

const columnOwner = (cell: Cell, texts: readonly string[]): Column =>
  isWriter(cell.text) || YOU.test(cell.text)
    ? 'writer'
    : somebody(cell.text, texts)

/** "Name", but not "Applicant name". */
const isNameOnly = (text: string) => isPersonName(text) && !isExplicit(text)

/**
 * " | Applicant | Spouse" and "Applicant | | Spouse | ": whom each column is
 * about. In the second one the details of each have their own labels.
 */
function columnOwners(
  row: readonly Cell[],
  below: ReadonlyArray<readonly Cell[]>,
): { owners: Column[]; labelled: boolean } | undefined {
  const cells = filled(row)
  if (cells.length < 2 || below.length === 0) return undefined
  if (cells.some((cell) => cell.kind === 'both')) return undefined
  // A text may have lost the tab of its empty first cell.
  if (
    row[0].kind !== 'empty' &&
    below.every((line) => line.length > row.length)
  )
    return columnOwners([readCell(''), ...row], below)
  const isSelf = ({ text }: Cell) => isWriter(text) || YOU.test(text)
  // Whoever stands next to "Applicant" is somebody else: "Plus one".
  const besideSelf =
    cells
      .slice(row[0].kind === 'empty' ? 0 : 1)
      .some((cell) => isSelf(cell) && !isNameOnly(cell.text)) &&
    below.some((line) => filled(line).length > 0 && startsWithLabel(line))
  // "Name | Department" are headings, but not "Applicant | Name of spouse".
  if (!besideSelf && cells.some((cell) => isPersonName(cell.text)))
    return undefined
  const names = (cell: Cell) =>
    isSelf(cell) ||
    mentionsOther(cell.text) ||
    (besideSelf && cell !== row[0] && !isHeading(cell))
  if (!cells.some((cell) => names(cell) && !isSelf(cell))) return undefined
  const [first] = row
  const starts = row.flatMap((cell, at) => (cell.kind === 'empty' ? [] : [at]))
  const labelled =
    first.kind !== 'empty' &&
    names(first) &&
    starts.every((at, index) => index === 0 || at - starts[index - 1] > 1)
  const fits =
    first.kind === 'empty'
      ? // " | Q1 | Manager" has a column that is about nobody.
        cells.every((cell) => names(cell) || !isHeading(cell))
      : (labelled || names(first) || first.kind === 'text') &&
        // "Position | Head teacher" is a label with its value.
        (labelled || cells.length > 2 || TITLE_HEADING.test(first.text)) &&
        cells.slice(1).every(names)
  if (!fits) return undefined
  // "Manager | Teacher" above names, not above "Phone | 555 ...".
  if (!labelled && names(first)) {
    if (!cells.every(names) || below.some(startsWithLabel)) return undefined
    const texts = below.flatMap((line) => line.map((cell) => cell.text))
    const owners = row.map((cell) => columnOwner(cell, texts))
    return { owners, labelled: false }
  }
  let owner: Column
  const owners = row.map((cell, at) => {
    if (at === 0 && !labelled) return undefined
    const texts = below.map((line) => line[at]?.text ?? '')
    if (cell.kind !== 'empty') owner = columnOwner(cell, texts)
    return owner
  })
  return { owners, labelled }
}

/** "Spouse Phone"; of "Plus one" only a field with the same label may ask. */
function ownedPair(owner: FactOwner, label: string, value: string): Pair {
  const key = `${owner.name} ${label}`
  return {
    key,
    value,
    other: true,
    ...(isPlain(key, true) && { sameLabel: true }),
  }
}

/** The facts of a row whose columns are about several people. */
function columnRow(
  row: readonly Cell[],
  { owners, labelled }: NonNullable<ReturnType<typeof columnOwners>>,
  known: Known,
): Pair[] {
  const ownerAt = (at: number) => owners[Math.min(at, owners.length - 1)]
  const label = row[0]
  return row.flatMap((cell, at): Pair[] => {
    const owner = ownerAt(at)
    if (cell.kind === 'empty' || !owner) return []
    const before = labelled ? row[at - 1] : label
    const isPair =
      at > 0 &&
      (labelled
        ? ownerAt(at - 1) === owner && before.kind === 'label'
        : cell !== label && LABEL.test(label.text))
    if (owner !== 'writer')
      return [
        ...notOwn([cell], known),
        ...(isPair
          ? [ownedPair(owner, before.text, value(cell, before.text))]
          : []),
      ]
    return isPair && cell.kind !== 'label'
      ? [{ key: before.text, value: value(cell, before.text) }]
      : []
  })
}

/** The facts of a row that is no heading, and whom the next one is about. */
function formRow(
  row: readonly Cell[],
  place: Place,
  known: Known,
): { pairs: Pair[]; known: Known } {
  const [first, second] = filled(row)
  // "Project manager | ada@example.com" at the top of a CV.
  const isOwnJob =
    place.isTop &&
    !place.isForm &&
    !known.owner &&
    first.kind === 'text' &&
    !isNoJob(first.text) &&
    (known.given !== undefined || !isFullName(second?.text ?? ''))
  const pairs = rowPairs(row)
  if (isOwnJob) return { pairs: pairs.filter(({ value }) => value), known }
  if (pairs.length > 0) {
    // "Emergency contact: | Grace | Phone: | 555": that is Grace's phone.
    const owned = ownedFacts(pairs, false, known)
    const office = place.isForm && isOffice(pairs[0].key)
    if (office) owned.known.owner = companyIn(row)
    // "Employer | Acme" with the phone of Acme on the next line of the cell.
    const theirs = owned.facts.filter(
      ({ key, other }) => other || mentionsOther(key),
    )
    const more = row.filter(
      (cell) =>
        (cell.whole !== cell.text || /\d[\d\s().-]{6,}\d/.test(cell.text)) &&
        (owned.known.owner ||
          theirs.some(({ value }) => cell.whole.includes(value))),
    )
    return {
      pairs: [
        ...owned.facts.filter(({ value }) => value),
        ...notOwn(office ? row : more, known),
      ],
      known: owned.known,
    }
  }
  const owner =
    place.isForm && isOffice(first.text)
      ? companyIn(row)
      : (speaksOf(row, place, known) ?? known.owner)
  // An email or phone in it is not the writer's. A form has a label for those.
  const isTheirs = owner || (place.isForm && !isOwnRow(row))
  return {
    pairs: isTheirs ? notOwn(row, known) : [],
    known: { ...known, owner },
  }
}

/** What only stands next to a company that somebody worked for. */
const JOB_LABEL =
  /\b(?:supervisor|reasons? for leaving|dates? (?:of employment|employed)|may we contact)\b/i

/** A row number in front of the labels: "1 | First name | Ada". */
const NUMBER = /^(?:\d{1,3}|[ivx]{1,4}|[a-z])[.)]?$/i
const NUMBER_HEADING = /^(?:#|no\.?|nr\.?|(?:s|sl|sr)\.? ?no\.?)$/i

/** Without its first column when that only counts the rows. */
function withoutNumbers(table: ReadonlyArray<readonly Cell[]>) {
  const rows = table.filter((row) => filled(row).length > 1)
  const counted = rows.filter((row) => NUMBER.test(row[0].text))
  const isHeaded =
    rows.length > 0 &&
    NUMBER_HEADING.test(rows[0][0].text) &&
    rows[0].length > 2
  return counted.length > 0 &&
    counted.length + (isHeaded ? 1 : 0) === rows.length &&
    (isHeaded || rows.every((row) => row[1] && isLabelLike(row[1])))
    ? { table: table.map((row) => row.slice(1)), isList: isHeaded }
    : { table, isList: false }
}

/** The facts of each row of a table. */
function readTable(
  all: ReadonlyArray<readonly Cell[]>,
  placeOf: (at: number) => Place,
  before: Known,
): { rows: Pair[][]; known: Known } {
  const { table, isList } = withoutNumbers(all)
  const rows: Pair[][] = []
  const isJob = table.some((row) =>
    row.some((cell) =>
      JOB_LABEL.test(cell.kind === 'both' ? cell.key : cell.text),
    ),
  )
  let known: Known = { ...before, isJob }
  while (rows.length < table.length) {
    const at = rows.length
    const row = table[at]
    const cells = filled(row)
    if (cells.length === 0) {
      rows.push([])
      continue
    }
    const rest = table.slice(at + 1)
    if (cells.length === 1 && cells[0].kind !== 'both') {
      known = below(row, rest, placeOf(at), known)
      rows.push(known.owner ? notOwn(row, known) : [])
      continue
    }
    const columns = columnOwners(row, rest)
    if (columns) {
      const next = rest.findIndex(
        (line) =>
          filled(line).length === 1 && sectionAbout(filled(line)[0].text),
      )
      const about = next < 0 ? rest : rest.slice(0, next)
      rows.push([], ...about.map((line) => columnRow(line, columns, known)))
      known = { ...known, owner: undefined }
    } else if (
      !hasEmptyFields(row) &&
      isHeadingRow(row, rest) &&
      (at === 0 || isHeadings(row)) &&
      !known.owner?.section
    ) {
      const next = rest.findIndex(mayStartWithLabel)
      const about = next < 0 ? rest : rest.slice(0, next)
      rows.push(
        [],
        ...(isList
          ? about.map((line) => notOwn(line, known))
          : headedRows(row, about, known)),
      )
      known = { ...known, owner: undefined }
    } else {
      const read = formRow(row, placeOf(at), known)
      rows.push(read.pairs)
      known = read.known
    }
  }
  return { rows, known }
}

/** What is known below a row with nothing but a heading, or an empty field. */
function below(
  row: readonly Cell[],
  rest: ReadonlyArray<readonly Cell[]>,
  { isForm, isTop }: Place,
  known: Known,
): Known {
  const [{ text }] = filled(row)
  // " | London" goes on with the row above.
  if (row[0].kind === 'empty') return known
  const about =
    isTop && !isForm && !isNoJob(text) ? undefined : sectionAbout(text)
  if (!about) return known
  if (about === 'writer') return { ...known, owner: undefined }
  // An empty "Spouse:" in front of "First name | Ada" would be a field.
  const next = rest.find((line) => filled(line).length > 0)
  const goesOn =
    next && (isLabelText(filled(next)[0].text) ? asksForPerson(next) : true)
  return goesOn ? { ...known, owner: about } : known
}

/** So many fields below each other may be empty. */
const MAX_EMPTY = 20

/** Whether a line is "Emergency contact:" with "City: | Leeds" below it. */
export function isEmptyField(lines: readonly string[], at: number): boolean {
  // "Nationality:" above it may be empty too.
  const above = lines
    .slice(Math.max(0, at - MAX_EMPTY), at)
    .findLast((line) => !line.trim() || line.includes('\t'))
  if (!above?.trim() || !lines[at]?.trim()) return false
  const next = lines
    .slice(at + 1, at + 1 + MAX_EMPTY)
    .find((line) => !/[:：]$/.test(line.trimEnd()))
  const row = next === undefined ? undefined : readRow(next)
  return (
    lines[at].trim().split('\t').length === 1 &&
    row !== undefined &&
    filled(row).length > 1 &&
    isLabelText(filled(row)[0].text) &&
    !asksForPerson(row)
  )
}

/** Whether a row can be the first one about somebody: "Name", "Phone". */
function asksForPerson(row: readonly Cell[]): boolean {
  const [first] = filled(row)
  const concept = conceptFromText(
    first.kind === 'both' ? first.key : first.text,
  )
  return /name|tel|email|bday|street|organization/.test(
    concept?.concept ?? 'name',
  )
}

/** The words of a heading, or undefined for a sentence or a labelled line. */
const headingIn = (line: string | undefined) =>
  line && line.length <= 60 && !/[@\t]|[.,;]$|:\s*\S/.test(line)
    ? line.trim()
    : undefined

/** How many lines at the top of a CV are about its writer. */
const TOP_LINES = 5

const namesOf = ({ given, family }: Writer): Writer => ({
  ...(given && { given }),
  ...(family && { family }),
})

/** The cells behind a name: "Ada Lovelace | Phone | 555 ...". */
function behindName(row: readonly Cell[]): Cell[] {
  const at = row.findIndex((cell) => cell.kind !== 'empty')
  const cells = row.slice(at + 1)
  return cells.length > 0 ? cells : [readCell('')]
}

/** The facts of the tables in a text. */
export function tableFacts(
  lines: readonly string[],
  /** The name of the writer, when the text gives it with a label. */
  writer: Writer | undefined,
  isForm = writer !== undefined,
): TableFacts {
  const facts = new Map<number, readonly RowFact[]>()
  const cells = lines.map(readRow)
  if (!cells.some(Boolean)) return { rows: facts }
  const full = lines.flatMap((line, at) => (line.trim() ? [at] : []))
  const top = new Set(full.slice(0, TOP_LINES))
  const name = isForm ? undefined : nameAtTop(cells[full[0]])
  if (name) cells[full[0]] = behindName(cells[full[0]] ?? [])
  const words = nameWords(name ?? '')
  let known: Known =
    writer ??
    (words.length > 0 ? { given: words[0], family: words.at(-1) } : {})
  for (let start = 0; start < lines.length; start++) {
    if (!cells[start]) continue
    let end = start
    while (end < lines.length && lines[end].trim()) end += 1
    // Behind the last row there may be other text.
    while (!cells[end - 1]) end -= 1
    const table = lines
      .slice(start, end)
      .map((line, at) => cells[start + at] ?? [readCell(line.trim())])
    const placeOf = (at: number) => ({ isForm, isTop: top.has(start + at) })
    const title = headingAbove(lines, start, isForm, top)
    const about = title ? sectionAbout(title) : undefined
    const owner = about === 'writer' ? undefined : about
    const read = readTable(table, placeOf, { ...known, owner })
    if (!known.given && !known.family) known = namesOf(read.known)
    for (const [at, pairs] of read.rows.entries()) {
      // A line without cells is a labelled line of the text, or a heading.
      if (!cells[start + at] && !pairs.some((pair) => pair.other)) continue
      const last = filled(table[at]).at(-1)?.whole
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
  return { rows: facts, ...(name && { name }) }
}

/** The heading right above a table, unless it is the job title in a CV. */
function headingAbove(
  lines: readonly string[],
  start: number,
  isForm: boolean,
  top: ReadonlySet<number>,
): string | undefined {
  const at = lines[start - 1]?.trim() ? start - 1 : start - 2
  const heading = headingIn(lines[at])
  return heading && (isForm || !top.has(at) || isNoJob(heading))
    ? heading
    : undefined
}

/** Words of a title that is written like a name: "Application Form". */
const NO_NAME =
  /\b(?:form|application|request|registration|invoice|receipt|quote|statement|information|details|report|agreement|contract|certificate|resume|curriculum|vitae|cv|profile|summary|contact|address|phone|email|list|record|history)\b/i

/** The name in the first cell of a text that is no form. */
function nameAtTop(row: readonly Cell[] | undefined): string | undefined {
  const first = row?.find((cell) => cell.kind !== 'empty')
  return first?.kind === 'text' &&
    isFullName(first.text) &&
    !NO_NAME.test(first.text) &&
    !mentionsPerson(first.text)
    ? first.text
    : undefined
}

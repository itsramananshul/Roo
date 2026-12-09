/**
 * A small, dependency-free Markdown reader for document generation. It turns
 * the subset of Markdown models actually write (headings, paragraphs, nested
 * bullet/numbered lists, pipe tables, fenced code, quotes, rules) into a flat
 * block list, and inline text into styled runs. `document_docx` renders these
 * blocks; keeping the parser separate keeps it unit-testable.
 */

export interface ListItem {
  text: string
  level: number
}

export type DocBlock =
  | { type: 'heading'; level: number; text: string }
  | { type: 'paragraph'; text: string }
  | { type: 'bullets'; items: ListItem[] }
  | { type: 'numbered'; items: ListItem[] }
  | { type: 'table'; header?: string[]; rows: string[][] }
  | { type: 'code'; text: string }
  | { type: 'quote'; text: string }
  | { type: 'pageBreak' }

export interface InlineRun {
  text: string
  bold?: boolean
  italic?: boolean
  code?: boolean
  link?: string
}

const HEADING = /^(#{1,6})\s+(.*?)\s*#*\s*$/
const BULLET = /^(\s*)[-*+]\s+(.*)$/
const NUMBERED = /^(\s*)\d+[.)]\s+(.*)$/
const FENCE = /^\s*(```|~~~)/
const RULE = /^\s*([-*_])(\s*\1){2,}\s*$/
const TABLE_DIVIDER = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/

function indentLevel(indent: string): number {
  const width = indent.replace(/\t/g, '    ').length
  return Math.min(Math.floor(width / 2), 4)
}

function splitTableRow(line: string): string[] {
  let trimmed = line.trim()
  if (trimmed.startsWith('|')) trimmed = trimmed.slice(1)
  if (trimmed.endsWith('|') && !trimmed.endsWith('\\|')) {
    trimmed = trimmed.slice(0, -1)
  }
  return trimmed
    .split(/(?<!\\)\|/)
    .map((cell) => cell.trim().replace(/\\\|/g, '|'))
}

/**
 * A block reader looks at the line at `index`. When it recognises its block it
 * returns the block (or none, for rules) and the index after it; otherwise
 * undefined, and the next reader is tried.
 */
type BlockReader = (
  lines: string[],
  index: number,
) => { block?: DocBlock; next: number } | undefined

const readFence: BlockReader = (lines, index) => {
  const fence = lines[index].match(FENCE)
  if (!fence) return undefined
  let next = index + 1
  const body: string[] = []
  while (next < lines.length && !lines[next].trim().startsWith(fence[1])) {
    body.push(lines[next])
    next++
  }
  return { block: { type: 'code', text: body.join('\n') }, next: next + 1 }
}

const readHeading: BlockReader = (lines, index) => {
  const heading = lines[index].match(HEADING)
  if (!heading) return undefined
  return {
    block: { type: 'heading', level: heading[1].length, text: heading[2] },
    next: index + 1,
  }
}

// Horizontal rules only separate sections in Markdown; the headings and
// paragraph spacing of the generated document already do that.
const readRule: BlockReader = (lines, index) =>
  RULE.test(lines[index]) ? { next: index + 1 } : undefined

const readTable: BlockReader = (lines, index) => {
  const line = lines[index]
  if (!line.includes('|') || !TABLE_DIVIDER.test(lines[index + 1] ?? '')) {
    return undefined
  }
  const rows: string[][] = []
  let next = index + 2
  while (
    next < lines.length &&
    lines[next].includes('|') &&
    lines[next].trim()
  ) {
    rows.push(splitTableRow(lines[next]))
    next++
  }
  return { block: { type: 'table', header: splitTableRow(line), rows }, next }
}

const readList: BlockReader = (lines, index) => {
  const type = BULLET.test(lines[index])
    ? 'bullets'
    : NUMBERED.test(lines[index])
      ? 'numbered'
      : undefined
  if (!type) return undefined
  const pattern = type === 'bullets' ? BULLET : NUMBERED
  const items: ListItem[] = []
  let next = index
  while (next < lines.length) {
    const current = lines[next]
    const match = current.match(pattern)
    if (match) {
      items.push({ text: match[2], level: indentLevel(match[1]) })
    } else if (current.trim() && /^\s{2,}/.test(current)) {
      // An indented line that is not a new item continues the previous one.
      items[items.length - 1].text += ` ${current.trim()}`
    } else {
      break
    }
    next++
  }
  return { block: { type, items }, next }
}

const readQuote: BlockReader = (lines, index) => {
  if (!lines[index].trimStart().startsWith('>')) return undefined
  const quote: string[] = []
  let next = index
  while (next < lines.length && lines[next].trimStart().startsWith('>')) {
    quote.push(lines[next].trimStart().replace(/^>\s?/, ''))
    next++
  }
  return { block: { type: 'quote', text: quote.join(' ') }, next }
}

const BLOCK_READERS: BlockReader[] = [
  readFence,
  readHeading,
  readRule,
  readTable,
  readList,
  readQuote,
]

/** Parses Markdown into document blocks. Unknown constructs degrade to paragraphs. */
export function parseMarkdownBlocks(markdown: string): DocBlock[] {
  const lines = markdown.replace(/\r\n?/g, '\n').split('\n')
  const blocks: DocBlock[] = []
  let paragraph: string[] = []
  const flushParagraph = () => {
    if (paragraph.length) {
      blocks.push({ type: 'paragraph', text: paragraph.join(' ') })
      paragraph = []
    }
  }

  let index = 0
  while (index < lines.length) {
    if (!lines[index].trim()) {
      flushParagraph()
      index++
      continue
    }
    let read: ReturnType<BlockReader>
    for (const reader of BLOCK_READERS) {
      read = reader(lines, index)
      if (read) break
    }
    if (read) {
      flushParagraph()
      if (read.block) blocks.push(read.block)
      index = read.next
    } else {
      paragraph.push(lines[index].trim())
      index++
    }
  }
  flushParagraph()
  return blocks
}

const INLINE =
  /(\*\*|__)(.+?)\1|(\*|_)(?!\s)(.+?)(?<!\s)\3|`([^`]+)`|\[([^\]]+)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g

/** Splits inline Markdown into runs: **bold**, *italic*, `code`, [text](url). */
export function parseInline(text: string): InlineRun[] {
  const runs: InlineRun[] = []
  let last = 0
  for (const match of text.matchAll(INLINE)) {
    const start = match.index ?? 0
    if (start > last) runs.push({ text: text.slice(last, start) })
    if (match[2] !== undefined) {
      runs.push(...parseInline(match[2]).map((run) => ({ ...run, bold: true })))
    } else if (match[4] !== undefined) {
      runs.push(
        ...parseInline(match[4]).map((run) => ({ ...run, italic: true })),
      )
    } else if (match[5] !== undefined) {
      runs.push({ text: match[5], code: true })
    } else if (match[6] !== undefined) {
      runs.push({ text: match[6], link: match[7] })
    }
    last = start + match[0].length
  }
  if (last < text.length) runs.push({ text: text.slice(last) })
  return runs.filter((run) => run.text.length > 0)
}

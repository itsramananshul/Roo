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
  /** Set when the item is marked differently from its list: bullets under a number. */
  marker?: 'bullet' | 'number'
}

export interface ListBlock {
  type: 'bullets' | 'numbered'
  items: ListItem[]
  /** The number the list starts at when it is not 1. */
  start?: number
  /** Goes on with the numbers of the last list of its type, after what came in between. */
  continues?: true
}

export type DocBlock =
  | { type: 'heading'; level: number; text: string }
  | { type: 'paragraph'; text: string }
  | ListBlock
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

const HEADING = /^(#{1,6})\s+(.*?)(?:\s+#+)?\s*$/
const BULLET = /^(\s*)[-*+]\s+(.*)$/
const NUMBERED = /^(\s*)(\d+)[.)]\s+(.*)$/
/** Far enough in to belong to the list item above it. */
const INDENTED = /^(?: ?\t|\s{2})/
const FENCE = /^\s*(`{3,}|~{3,})(.*)$/
const RULE = /^\s*([-*_])(\s*\1){2,}\s*$/
const SETEXT_UNDERLINE = /^\s*(=+|-+)\s*$/
const TABLE_DIVIDER = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/

/**
 * An item's nesting level, from the indents of the items it sits under: how
 * many spaces make a level differs (2 under "-", 3 or 4 under "1.").
 * `open` holds those indents and is updated for this item.
 */
function nestingLevel(indent: string, open: number[]): number {
  const width = indent.replace(/\t/g, '    ').length
  while (open.length > 0 && width < open[open.length - 1]) open.pop()
  if (open.length === 0 || width >= open[open.length - 1] + 2) open.push(width)
  return Math.min(open.length - 1, 4)
}

function splitTableRow(line: string): string[] {
  let trimmed = line.trim()
  if (trimmed.startsWith('|')) trimmed = trimmed.slice(1)
  if (trimmed.endsWith('|') && !trimmed.endsWith('\\|')) {
    trimmed = trimmed.slice(0, -1)
  }
  return trimmed.split(/(?<!\\)\|/).map((cell) =>
    cell
      .trim()
      .replace(/\\\|/g, '|')
      .replace(/<br\s*\/?>/gi, '\n'),
  )
}

interface ListState {
  /** The list that goes on when another item follows: only indented lines came after it. */
  open?: { type: ListBlock['type']; indents: number[] }
  /** The number written at the last item of a numbered list. */
  lastNumber?: number
}

interface ItemLine {
  type: ListBlock['type']
  indent: string
  text: string
  number?: number
}

function itemAt(line: string): ItemLine | undefined {
  // "* * *" is a rule, not an item.
  if (RULE.test(line)) return undefined
  const bullet = line.match(BULLET)
  if (bullet) return { type: 'bullets', indent: bullet[1], text: bullet[2] }
  const numbered = line.match(NUMBERED)
  return numbered
    ? {
        type: 'numbered',
        indent: numbered[1],
        text: numbered[3],
        number: Number(numbered[2]),
      }
    : undefined
}

/**
 * A block reader looks at the line at `index`. When it recognises its block it
 * returns the block (or none, for rules) and the index after it; otherwise
 * undefined, and the next reader is tried.
 */
type BlockReader = (
  lines: string[],
  index: number,
  lists: ListState,
) => { block?: DocBlock; next: number } | undefined

const readFence: BlockReader = (lines, index) => {
  const fence = lines[index].match(FENCE)
  if (!fence) return undefined
  // A backtick fence's info string cannot hold a backtick: ```code``` is an
  // inline code span in a paragraph, not an opening fence.
  if (fence[1]?.startsWith('`') && fence[2]?.includes('`')) return undefined
  let next = index + 1
  const body: string[] = []
  const marker = fence[1] ?? ''
  const closes = (line: string) => {
    const trimmed = line.trim()
    return (
      trimmed.length >= marker.length &&
      [...trimmed].every((character) => character === marker[0])
    )
  }
  while (next < lines.length && !closes(lines[next])) {
    body.push(lines[next])
    next++
  }
  return { block: { type: 'code', text: body.join('\n') }, next: next + 1 }
}

const readHeading: BlockReader = (lines, index, { open }) => {
  const line = open ? lines[index].trimStart() : lines[index]
  const heading = line.match(HEADING)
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

const readQuote: BlockReader = (lines, index) => {
  if (!lines[index].trimStart().startsWith('>')) return undefined
  const quote: string[] = []
  let next = index
  while (next < lines.length && lines[next].trimStart().startsWith('>')) {
    quote.push(lines[next].trimStart().replace(/^>\s?/, '').trim())
    next++
  }
  // An empty ">" line or a list item starts a new line; wrapped text joins.
  const paragraphs: string[] = []
  let current: string[] = []
  const flush = () => {
    if (current.length) {
      paragraphs.push(current.join(' '))
      current = []
    }
  }
  for (const line of quote) {
    if (!line || itemAt(line)) {
      flush()
      if (line) paragraphs.push(line)
    } else {
      current.push(line)
    }
  }
  flush()
  return { block: { type: 'quote', text: paragraphs.join('\n') }, next }
}

const readUnderlinedHeading: BlockReader = (lines, index) => {
  const underline = lines[index + 1]?.match(SETEXT_UNDERLINE)
  if (!underline) return undefined
  return {
    block: {
      type: 'heading',
      level: underline[1].startsWith('=') ? 1 : 2,
      text: lines[index].trim(),
    },
    next: index + 2,
  }
}

/** Blocks that stand on their own even when they are indented under an item. */
const ITEM_BLOCK_READERS: BlockReader[] = [
  readFence,
  readHeading,
  readTable,
  readQuote,
]

const readList: BlockReader = (lines, index, lists) => {
  const first = itemAt(lines[index])
  if (!first) return undefined

  /** Whether an item belongs to the open list; `apart` when something is in between. */
  const goesOn = (item: ItemLine, apart: boolean): boolean => {
    if (!lists.open) return false
    if (INDENTED.test(item.indent)) return true
    if (item.type !== lists.open.type) return false
    // "1. 2. 3.", a blank line and "1." again is a new list; "1. 1. 1." is not.
    if (apart && item.type === 'numbered' && item.number !== undefined) {
      const last = lists.lastNumber ?? 0
      if (item.number === 1 ? last > 1 : item.number !== last + 1) return false
    }
    return true
  }

  let list = goesOn(first, true) ? lists.open : undefined
  let continues = list !== undefined
  if (!list) {
    list = { type: first.type, indents: [] }
    lists.open = list
    // "1. one", a paragraph, "2. two".
    continues =
      first.number !== undefined && first.number - 1 === lists.lastNumber
  }
  const { type, indents } = list

  const items: ListItem[] = []
  let next = index
  while (next < lines.length) {
    // Blank lines between items belong to the list; ending it there would
    // start the numbering over at every item.
    let at = next
    while (at < lines.length && !lines[at].trim()) at++
    const line = lines[at]
    if (line === undefined) break
    const item = itemAt(line)
    if (item) {
      if (at > index && !goesOn(item, at > next)) break
      const level = nestingLevel(item.indent, indents)
      if (level === 0 && item.type === 'numbered')
        lists.lastNumber = item.number
      items.push({
        text: item.text,
        level,
        ...(item.type !== type && {
          marker: item.type === 'bullets' ? 'bullet' : 'number',
        }),
      })
    } else if (
      at === next &&
      INDENTED.test(line) &&
      !ITEM_BLOCK_READERS.some((read) => read(lines, at, lists))
    ) {
      // An indented line right below continues the text of the item.
      items[items.length - 1].text += ` ${line.trim()}`
    } else {
      break
    }
    next = at + 1
  }
  const start =
    type === 'numbered' &&
    !continues &&
    first.number !== undefined &&
    first.number !== 1
      ? first.number
      : undefined
  return {
    block: {
      type,
      items,
      ...(start !== undefined && { start }),
      ...(continues && { continues: true as const }),
    },
    next,
  }
}

const BLOCK_READERS: BlockReader[] = [
  readFence,
  readHeading,
  readRule,
  readTable,
  readList,
  readQuote,
  readUnderlinedHeading,
]

/** "[chart]: https://a.com/c.png"; footnotes ("[^1]: ...") are text. */
const DEFINITION =
  /^ {0,3}\[([^\]^][^\]]*)\]:\s*(?:<([^>]+)>|(\S+))(?:\s+(?:"[^"]*"|'[^']*'|\([^)]*\)))?\s*$/
const CODE_SPAN = String.raw`(?<ticks>\x60+)(?!\x60).*?(?<!\x60)\k<ticks>(?!\x60)`
const PICTURE_REFERENCE = new RegExp(
  String.raw`${CODE_SPAN}|!\[(?<label>[^\]]*)\]\[(?<name>[^\]]*)\]`,
  'g',
)
/** A link's label may be a picture, as in badges. */
const LINK_REFERENCE = new RegExp(
  String.raw`${CODE_SPAN}|(?<!!)\[(?<label>(?:!\[[^\]]*\]\([^()\s]*\)|[^[\]])+)\]\[(?<name>[^\]]*)\]`,
  'g',
)

/**
 * Writes the address into pictures and links that only name it
 * ("![Chart][chart]"), and drops the lines that defined those addresses.
 */
function resolveReferences(lines: string[]): string[] {
  const inFence = new Set<number>()
  const addresses = new Map<string, string>()
  const nameOf = (text: string) =>
    text.trim().replace(/\s+/g, ' ').toLowerCase()
  for (let index = 0; index < lines.length; index++) {
    const fence = readFence(lines, index, {})
    if (fence) {
      for (let line = index; line < fence.next; line++) inFence.add(line)
      index = fence.next - 1
      continue
    }
    const match = DEFINITION.exec(lines[index])
    if (!match) continue
    const name = nameOf(match[1])
    const address = (match[2] ?? match[3]).replace(/\s/g, '%20')
    if (!addresses.has(name)) addresses.set(name, address)
  }
  if (addresses.size === 0) return lines
  const used = new Set<string>()
  const resolve = (line: string, pattern: RegExp, mark: string) =>
    line.replace(pattern, (...found) => {
      const { label, name } = found.at(-1) as Record<string, string | undefined>
      const key = nameOf(name || label || '')
      const address = addresses.get(key)
      if (label === undefined || address === undefined) return found[0]
      used.add(key)
      return `${mark}[${label}](${address})`
    })
  const resolved = lines.map((line, index) =>
    inFence.has(index)
      ? line
      : resolve(resolve(line, PICTURE_REFERENCE, '!'), LINK_REFERENCE, ''),
  )
  return resolved.filter((line, index) => {
    const name = inFence.has(index) ? undefined : DEFINITION.exec(line)?.[1]
    return name === undefined || !used.has(nameOf(name))
  })
}

/** Parses Markdown into document blocks. Unknown constructs degrade to paragraphs. */
export function parseMarkdownBlocks(markdown: string): DocBlock[] {
  const lines = resolveReferences(markdown.replace(/\r\n?/g, '\n').split('\n'))
  const blocks: DocBlock[] = []
  const lists: ListState = {}
  let paragraph: Array<{ text: string; hardBreak?: 'spaces' | 'backslash' }> =
    []
  const flushParagraph = () => {
    if (paragraph.length) {
      let text = ''
      for (const [i, line] of paragraph.entries()) {
        // The last line has nothing to break from: its backslash is text.
        if (i === paragraph.length - 1) text += line.text
        else if (line.hardBreak === 'backslash')
          text += `${line.text.slice(0, -1)}\n`
        else text += `${line.text}${line.hardBreak ? '\n' : ' '}`
      }
      blocks.push({ type: 'paragraph', text })
      paragraph = []
    }
  }
  const pushParagraphLine = (line: string) => {
    const backslashes = /\\+$/.exec(line)?.[0].length ?? 0
    const text = line.trim()
    if (backslashes % 2 === 1 && !ENDS_IN_WINDOWS_PATH.test(text)) {
      paragraph.push({ text, hardBreak: 'backslash' })
    } else {
      paragraph.push({
        text,
        ...(/ {2,}$/.test(line) && { hardBreak: 'spaces' }),
      })
    }
  }

  let index = 0
  while (index < lines.length) {
    if (!lines[index].trim()) {
      flushParagraph()
      index++
      continue
    }
    const item = itemAt(lines[index])
    if (
      paragraph.length > 0 &&
      item?.type === 'numbered' &&
      item.number !== 1
    ) {
      // Only an item numbered 1 may interrupt a paragraph.
      pushParagraphLine(lines[index])
      index++
      continue
    }
    if (!INDENTED.test(lines[index]) && !item) {
      lists.open = undefined
    }
    let read: ReturnType<BlockReader>
    for (const reader of BLOCK_READERS) {
      read = reader(lines, index, lists)
      if (read) break
    }
    if (read) {
      flushParagraph()
      if (read.block) blocks.push(read.block)
      index = read.next
    } else {
      pushParagraphLine(lines[index])
      index++
    }
  }
  flushParagraph()
  return blocks
}

/**
 * "_" inside a word, a file name or an address is part of it (user_id,
 * a_b@x.com, __init__.py), so it only marks text at the edges of words.
 */
const UNDERSCORE_OPENS = String.raw`(?<![\p{L}\p{N}_]|[\p{L}\p{N}][./\\@])`
const UNDERSCORE_CLOSES = String.raw`(?![\p{L}\p{N}_]|[./\\@][\p{L}\p{N}])`
/**
 * "*" inside a sum is a times sign (5*3, width*height). Scripts written
 * without spaces around words are left out: emphasis touches its neighbours there.
 */
const FACTOR = String.raw`\p{Script=Latin}\p{Script=Greek}\p{Script=Cyrillic}\d`
const NOT_TIMES = String.raw`(?!(?<=[${FACTOR})])\*[${FACTOR}(])`
const NOT_POWER = String.raw`(?!(?<=\d)\*\*\d)`

/**
 * A Windows path (C:\Users\anna\.config, \\server\share, %APPDATA%\x): its
 * backslashes are part of it. A folder name may go on after a space when the
 * next word starts like a name does (Program Files (x86)). With doubled
 * backslashes the path is escaped already and read as Markdown.
 */
const PATH_CHAR = String.raw`[^\s\\\x60<>"|*?:[\]]`
const WINDOWS_PATH = [
  String.raw`(?<![\p{L}\p{N}\\])`,
  String.raw`(?:(?:[A-Za-z]:|%\w+%)\\(?!\\)|\\\\(?=${PATH_CHAR}+\\${PATH_CHAR}))`,
  String.raw`(?:${PATH_CHAR}+(?:[ ][\p{Lu}\p{N}(&-]${PATH_CHAR}*)*\\(?!\\))*`,
  `${PATH_CHAR}*`,
  // All files of a folder: C:\logs\*.txt
  String.raw`(?:(?<=\\)\*(?:\.[\w*]+)?(?![\w*]))?`,
].join('')

/** "D:\Exports\" at the end of a line, which is no line break. */
const ENDS_IN_WINDOWS_PATH = new RegExp(
  String.raw`${WINDOWS_PATH}(?<=\\)$`,
  'u',
)

const ESCAPES = [WINDOWS_PATH, /\\(?<escaped>[!-/:-@[-`{-~])/.source]

const LINK_ADDRESS = String.raw`(?:[^()\s]|\([^()\s]*\))+`
const LINK_TITLE = String.raw`(?:\s+"[^"]*")?`
const LINK_TARGET = `${LINK_ADDRESS}${LINK_TITLE}`

const INLINE = [
  // Bare web addresses stay as they are.
  String.raw`(?:https?:\/\/|www\.)[^\s<>[\]\x60]+`,
  String.raw`${NOT_POWER}\*\*(?<boldStar>.+?)${NOT_POWER}\*\*(?!\*)`,
  String.raw`${UNDERSCORE_OPENS}__(?=_?[^\s_])(?<boldLine>.+?)(?<!\s)__${UNDERSCORE_CLOSES}`,
  String.raw`(?<!\*)${NOT_TIMES}\*(?![\s*])(?<italicStar>.+?)(?<=[^\s*]|[^*]\*\*)${NOT_TIMES}\*(?!\*)`,
  String.raw`${UNDERSCORE_OPENS}_(?![\s_])(?<italicLine>.+?)(?<!\s)_${UNDERSCORE_CLOSES}`,
  String.raw`(?<!\x60)(?<ticks>\x60{2,})(?!\x60)(?<multiCode>[\s\S]*?)(?<!\x60)\k<ticks>(?!\x60)`,
  String.raw`\x60(?<code>[^\x60]+)\x60`,
  // A picture inside a link, as in badges: its label, with the link's address.
  String.raw`\[!\[(?<badge>[^\]]*)\]\(${LINK_TARGET}\)\]\((?<badgeLink>${LINK_ADDRESS})${LINK_TITLE}\)`,
  String.raw`!\[(?<picture>[^\]]*)\]\((?<pictureLink>${LINK_ADDRESS})${LINK_TITLE}\)`,
  // A picture whose address has spaces in it, or is only named: ![Chart][chart].
  String.raw`!\[(?<loosePicture>[^\]]*)\](?:\((?<looseLink>(?:[^()\n]|\([^()\n]*\))*?)${LINK_TITLE}\)|\[[^\]]*\])`,
  String.raw`\[(?<label>[^\]]+)\]\((?<link>${LINK_ADDRESS})${LINK_TITLE}\)`,
]

/** Any picture on a line, in all the ways `parseInline` reads one. */
export const MARKDOWN_PICTURE =
  /!\[[^\]]*\](?:\((?:[^()\n]|\([^()\n]*\))*\)|\[[^\]]*\])/g

const INLINE_MARKDOWN = new RegExp([...ESCAPES, ...INLINE].join('|'), 'gu')
const INLINE_PLAIN = new RegExp(INLINE.join('|'), 'gu')

/**
 * Splits inline Markdown into runs: **bold**, *italic*, `code`, [text](url).
 * A picture keeps its label as a link; the document tools do not embed images.
 * Text that was not written as Markdown keeps every backslash (escapes: false).
 */
export function parseInline(
  text: string,
  options: { escapes?: boolean } = {},
): InlineRun[] {
  const pattern = options.escapes === false ? INLINE_PLAIN : INLINE_MARKDOWN
  const runs: InlineRun[] = []
  let last = 0
  for (const match of text.matchAll(pattern)) {
    const {
      escaped,
      boldStar,
      boldLine,
      italicStar,
      italicLine,
      multiCode,
      code,
      badge,
      badgeLink,
      pictureLink,
      looseLink,
    } = match.groups ?? {}
    const picture = match.groups?.picture ?? match.groups?.loosePicture
    const label = match.groups?.label ?? badge ?? picture
    const address =
      match.groups?.link ??
      badgeLink ??
      pictureLink ??
      looseLink?.trim().replace(/^<|>$/g, '').replace(/\s/g, '%20') ??
      ''
    // Only a web address is of use to who reads the document.
    const isReachable = picture === undefined || /^https?:/i.test(address)
    const bold = boldStar ?? boldLine
    const italic = italicStar ?? italicLine
    let found: InlineRun[]
    if (escaped !== undefined) {
      found = [{ text: escaped }]
    } else if (bold !== undefined) {
      found = parseInline(bold, options).map((run) => ({ ...run, bold: true }))
    } else if (italic !== undefined) {
      found = parseInline(italic, options).map((run) => ({
        ...run,
        italic: true,
      }))
    } else if (multiCode !== undefined) {
      let content = multiCode.replace(/\n/g, ' ')
      if (content.startsWith(' ') && content.endsWith(' ') && content.trim()) {
        content = content.slice(1, -1)
      }
      found = [{ text: content, code: true }]
    } else if (code !== undefined) {
      found = [{ text: code, code: true }]
    } else if (label !== undefined) {
      found = parseInline(label, options).map((run) => ({
        ...run,
        ...(isReachable && { link: address }),
      }))
    } else {
      continue // A path or a bare web address: part of the text around it.
    }
    const start = match.index ?? 0
    if (start > last) runs.push({ text: text.slice(last, start) })
    runs.push(...found)
    last = start + match[0].length
  }
  if (last < text.length) runs.push({ text: text.slice(last) })
  const merged: InlineRun[] = []
  for (const run of runs) {
    if (!run.text) continue
    const previous = merged[merged.length - 1]
    if (
      previous &&
      previous.bold === run.bold &&
      previous.italic === run.italic &&
      previous.code === run.code &&
      previous.link === run.link
    ) {
      previous.text += run.text
    } else {
      merged.push({ ...run })
    }
  }
  return merged
}

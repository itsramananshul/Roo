/**
 * In-page halves of the `extract` tool.
 *
 * These functions are serialized with `Function.prototype.toString()` and run
 * inside the page through `Runtime.evaluate`, exactly like `evaluate` runs
 * agent code. They must therefore be fully self-contained: no imports, no
 * references to module scope, only DOM globals. Keeping them as real
 * functions (instead of string templates) lets tests run the same code against
 * a fixture DOM, so detection stays deterministic and verifiable.
 */

export interface ExtractFieldSpec {
  selector?: string
  attr?: string
}

export type ExtractSpec =
  | { mode: 'tables'; maxRows: number; maxCellChars: number; maxTables: number }
  | {
      mode: 'records'
      itemSelector: string
      fields: Record<string, ExtractFieldSpec>
      maxRows: number
      maxCellChars: number
    }
  | { mode: 'auto'; maxRows: number; maxCellChars: number }

export interface ExtractedDataset {
  name: string
  header: string[]
  rows: string[][]
  /** Rows found before the `maxRows` bound was applied. */
  totalRows: number
  /** Where the data came from: a table description or the item selector. */
  source: string
  /** Auto mode: per-column selector/attr, reusable with mode="records". */
  fields?: Record<string, ExtractFieldSpec>
}

export interface ExtractPageResult {
  datasets: ExtractedDataset[]
  error?: string
}

export function extractInPage(spec: ExtractSpec): ExtractPageResult {
  const SKIP_TAGS = new Set([
    'SCRIPT',
    'STYLE',
    'NOSCRIPT',
    'TEMPLATE',
    'SVG',
    'HEAD',
    'META',
    'LINK',
    'IFRAME',
  ])
  const MAX_SCAN_ELEMENTS = 30000
  const MAX_AUTO_COLUMNS = 30

  const clip = (value: string) =>
    value.length > spec.maxCellChars ? value.slice(0, spec.maxCellChars) : value
  const squash = (value: string | null | undefined) =>
    (value ?? '').replace(/\s+/g, ' ').trim()
  const textOf = (element: Element): string => {
    const inner = (element as HTMLElement).innerText
    return clip(squash(typeof inner === 'string' ? inner : element.textContent))
  }
  const ownText = (element: Element): string => {
    let text = ''
    for (const node of Array.from(element.childNodes)) {
      if (node.nodeType === 3) text += ` ${node.textContent ?? ''}`
    }
    return clip(squash(text))
  }
  const escapeIdent = (value: string): string => {
    const css = (globalThis as { CSS?: { escape?: (v: string) => string } }).CSS
    if (css?.escape) return css.escape(value)
    return value.replace(/[^a-zA-Z0-9_-]/g, (char) => `\\${char}`)
  }
  const attrValue = (element: Element, attr: string | undefined): string => {
    if (!attr || attr === 'text') return textOf(element)
    if (attr === 'html') return clip(element.innerHTML)
    // href/src properties resolve to absolute URLs; attributes stay as written.
    if (attr === 'href' || attr === 'src') {
      const property = (element as unknown as Record<string, unknown>)[attr]
      if (typeof property === 'string' && property) return clip(property)
    }
    return clip(element.getAttribute(attr) ?? '')
  }

  const isCell = (element: Element) =>
    element.tagName === 'TD' || element.tagName === 'TH'
  const cellsOf = (tr: Element) => Array.from(tr.children).filter(isCell)

  /** Expands colspan/rowspan into a rectangular grid so columns line up. */
  const gridFromRows = <T>(
    rows: Element[][],
    read: (cell: Element) => T,
    empty: T,
  ): T[][] => {
    const grid: T[][] = []
    const pending: Array<{ value: T; left: number } | undefined> = []
    rows.forEach((cells, rowIndex) => {
      const row: T[] = []
      grid[rowIndex] = row
      let column = 0
      const fillPending = () => {
        while (pending[column] && (pending[column]?.left ?? 0) > 0) {
          const span = pending[column]
          if (!span) break
          row[column] = span.value
          span.left -= 1
          column += 1
        }
      }
      for (const cell of cells) {
        fillPending()
        const value = read(cell)
        const colspan = Math.min(
          Math.max(Number(cell.getAttribute('colspan')) || 1, 1),
          100,
        )
        const rowspan = Math.min(
          Math.max(Number(cell.getAttribute('rowspan')) || 1, 1),
          1000,
        )
        for (let offset = 0; offset < colspan; offset++) {
          row[column] = value
          pending[column] =
            rowspan > 1 ? { value, left: rowspan - 1 } : undefined
          column += 1
        }
      }
      fillPending()
      for (let index = 0; index < row.length; index++) {
        if (row[index] === undefined) row[index] = empty
      }
    })
    return grid
  }

  const finishTable = (
    name: string,
    source: string,
    headerRows: string[][],
    bodyRows: string[][],
  ): ExtractedDataset | undefined => {
    const width = Math.max(
      0,
      ...headerRows.map((row) => row.length),
      ...bodyRows.map((row) => row.length),
    )
    if (width === 0 || bodyRows.length === 0) return undefined
    const header: string[] = []
    for (let column = 0; column < width; column++) {
      const parts = headerRows
        .map((row) => row[column] ?? '')
        .filter((part, index, all) => part && all.indexOf(part) === index)
      header.push(parts.join(' / ') || `Column ${column + 1}`)
    }
    const rows = bodyRows
      .filter((row) => row.some((cell) => cell !== ''))
      .map((row) => {
        const padded = row.slice(0, width)
        while (padded.length < width) padded.push('')
        return padded
      })
    return {
      name,
      header,
      rows: rows.slice(0, spec.maxRows),
      totalRows: rows.length,
      source,
    }
  }

  const extractHtmlTable = (
    table: Element,
    index: number,
  ): ExtractedDataset | undefined => {
    const trs: Array<{ tr: Element; inHead: boolean }> = []
    for (const child of Array.from(table.children)) {
      if (child.tagName === 'TR') trs.push({ tr: child, inHead: false })
      if (['THEAD', 'TBODY', 'TFOOT'].includes(child.tagName)) {
        for (const tr of Array.from(child.children)) {
          if (tr.tagName === 'TR') {
            trs.push({ tr, inHead: child.tagName === 'THEAD' })
          }
        }
      }
    }
    if (trs.length === 0) return undefined
    const grid = gridFromRows(
      trs.map(({ tr }) => cellsOf(tr)),
      textOf,
      '',
    )
    let headerCount = trs.filter(({ inHead }) => inHead).length
    if (headerCount === 0) {
      // No <thead>: leading rows made only of <th> are the header.
      while (
        headerCount < trs.length - 1 &&
        Array.from(trs[headerCount].tr.children).every(
          (cell) => cell.tagName === 'TH',
        )
      ) {
        headerCount += 1
      }
    }
    const caption = table.querySelector('caption')
    const name =
      squash(caption?.textContent) ||
      squash(table.getAttribute('aria-label')) ||
      `Table ${index + 1}`
    return finishTable(
      name,
      `<table> #${index + 1}`,
      grid.slice(0, headerCount),
      grid.slice(headerCount),
    )
  }

  const extractAriaGrid = (
    grid: Element,
    index: number,
  ): ExtractedDataset | undefined => {
    // Nested grids own their own rows; keep only rows whose nearest grid is this one.
    const rows = Array.from(grid.querySelectorAll('[role="row"]')).filter(
      (row) =>
        row.closest('[role="grid"],[role="table"],[role="treegrid"]') === grid,
    )
    const cellSelector =
      '[role="columnheader"],[role="rowheader"],[role="cell"],[role="gridcell"]'
    const headerRows: string[][] = []
    const bodyRows: string[][] = []
    for (const row of rows) {
      const cells = Array.from(row.querySelectorAll(cellSelector)).filter(
        (cell) => cell.closest('[role="row"]') === row,
      )
      if (cells.length === 0) continue
      const values = cells.map(textOf)
      const isHeader = cells.every(
        (cell) => cell.getAttribute('role') === 'columnheader',
      )
      if (isHeader && bodyRows.length === 0) headerRows.push(values)
      else bodyRows.push(values)
    }
    const name =
      squash(grid.getAttribute('aria-label')) ||
      `${grid.getAttribute('role')} ${index + 1}`
    return finishTable(
      name,
      `[role=${grid.getAttribute('role')}] #${index + 1}`,
      headerRows,
      bodyRows,
    )
  }

  const tables = (maxTables: number): ExtractPageResult => {
    const datasets: ExtractedDataset[] = []
    const htmlTables = Array.from(document.querySelectorAll('table'))
    htmlTables.forEach((table, index) => {
      const dataset = extractHtmlTable(table, index)
      if (dataset) datasets.push(dataset)
    })
    const ariaGrids = Array.from(
      document.querySelectorAll(
        '[role="grid"],[role="table"],[role="treegrid"]',
      ),
    ).filter((element) => element.tagName !== 'TABLE')
    ariaGrids.forEach((grid, index) => {
      const dataset = extractAriaGrid(grid, index)
      if (dataset) datasets.push(dataset)
    })
    return { datasets: datasets.slice(0, maxTables) }
  }

  const records = (
    itemSelector: string,
    fields: Record<string, ExtractFieldSpec>,
  ): ExtractPageResult => {
    let items: Element[]
    try {
      items = Array.from(document.querySelectorAll(itemSelector))
    } catch {
      return { datasets: [], error: `Invalid itemSelector: ${itemSelector}` }
    }
    const names = Object.keys(fields)
    const rows: string[][] = []
    for (const item of items) {
      const row: string[] = []
      for (const name of names) {
        const field = fields[name]
        let target: Element | null = item
        if (field.selector && field.selector !== '.') {
          try {
            target = item.querySelector(field.selector)
          } catch {
            return {
              datasets: [],
              error: `Invalid selector for field "${name}": ${field.selector}`,
            }
          }
        }
        row.push(target ? attrValue(target, field.attr) : '')
      }
      rows.push(row)
    }
    return {
      datasets: [
        {
          name: 'records',
          header: names,
          rows: rows.slice(0, spec.maxRows),
          totalRows: rows.length,
          source: itemSelector,
        },
      ],
    }
  }

  const signatureOf = (element: Element): string => {
    const classes = Array.from(element.classList)
      .filter((name) => /^[a-zA-Z_-][\w-]*$/.test(name))
      .sort()
    return [element.tagName.toLowerCase(), ...classes].join('.')
  }
  const selectorForSignature = (signature: string): string => {
    const [tag, ...classes] = signature.split('.')
    return [tag, ...classes.map(escapeIdent)].join('.')
  }
  const cellColumns = new Map<Element, number>()
  /** The column a table cell starts in, from 1, counting merged cells. */
  const columnOf = (cell: Element): number => {
    if (!cellColumns.has(cell)) {
      const rows = Array.from(cell.parentElement?.parentElement?.children ?? [])
      const grid = gridFromRows<Element | undefined>(
        rows.filter((row) => row.tagName === 'TR').map(cellsOf),
        (each) => each,
        undefined,
      )
      for (const row of grid) {
        row.forEach((each, index) => {
          if (each && !cellColumns.has(each)) cellColumns.set(each, index + 1)
        })
      }
    }
    return cellColumns.get(cell) ?? 1
  }
  /**
   * One step from an item down to a value. What a table cell means is told by
   * its column, not by its class, which often only marks a value (up, down).
   */
  const stepTo = (child: Element): string =>
    isCell(child)
      ? `:nth-child(${columnOf(child)} of td, th)`
      : selectorForSignature(signatureOf(child))
  const cssPath = (element: Element): string => {
    const parts: string[] = []
    let current: Element | null = element
    while (current && current.tagName !== 'HTML') {
      if (current.id && /^[a-zA-Z][\w-]*$/.test(current.id)) {
        parts.unshift(`#${escapeIdent(current.id)}`)
        break
      }
      if (current.tagName === 'BODY') {
        parts.unshift('body')
        break
      }
      const tag = current.tagName.toLowerCase()
      const parent: Element | null = current.parentElement
      if (parent) {
        const sameTag = Array.from(parent.children).filter(
          (sibling) => sibling.tagName === current?.tagName,
        )
        parts.unshift(
          sameTag.length > 1
            ? `${tag}:nth-of-type(${sameTag.indexOf(current) + 1})`
            : tag,
        )
      } else {
        parts.unshift(tag)
      }
      current = parent
    }
    return parts.join(' > ')
  }

  /** One element inside an item: a value plus how to re-select it. */
  interface Leaf {
    key: string
    selector: string
    attr?: string
    label: string
    value: string
    /** The table column it is in, when the item is a table row. */
    column?: number
  }

  const leavesOf = (item: Element): Leaf[] => {
    const leaves: Leaf[] = []
    let column: number | undefined
    const seen = new Map<string, number>()
    const add = (leaf: Omit<Leaf, 'key'>) => {
      const base = `${leaf.selector}@${leaf.attr ?? 'text'}`
      const count = (seen.get(base) ?? 0) + 1
      seen.set(base, count)
      // Repeated identical paths inside one item (two <span>s) cannot be
      // re-selected with querySelector, so only the first is a column.
      if (count > 1) return
      leaves.push({ ...leaf, key: base, ...(column && { column }) })
    }
    /** Text, link and image values a single element contributes. */
    const valuesOf = (child: Element, selector: string, label: string) => {
      const tag = child.tagName.toLowerCase()
      const text = ownText(child)
      if (text) add({ selector, label, value: textOf(child) })
      const linkAttr =
        tag === 'a' && child.getAttribute('href')
          ? 'href'
          : tag === 'img' && child.getAttribute('src')
            ? 'src'
            : undefined
      if (linkAttr) {
        add({
          selector,
          attr: linkAttr,
          label: `${label}_${linkAttr === 'href' ? 'link' : 'image'}`,
          value: attrValue(child, linkAttr),
        })
      }
      return text
    }
    const walk = (element: Element, path: string[]) => {
      for (const child of Array.from(element.children)) {
        if (SKIP_TAGS.has(child.tagName.toUpperCase())) continue
        if (child.getAttribute('aria-hidden') === 'true') continue
        if (element === item && isCell(child)) column = columnOf(child)
        const childPath = [...path, stepTo(child)]
        const label =
          Array.from(child.classList)[0] || child.tagName.toLowerCase()
        const text = valuesOf(child, childPath.join(' > '), label)
        // Text already captured for this element covers its inline children.
        if (!text || child.children.length > 0) walk(child, childPath)
      }
    }
    const own = ownText(item)
    if (own) add({ selector: '.', label: 'text', value: textOf(item) })
    walk(item, [])
    return leaves
  }

  interface ItemGroup {
    parent: Element
    signature: string
    items: Element[]
    score: number
  }

  /** Groups a parent's children by tag+classes; groups of 3+ are item candidates. */
  const siblingGroups = (parent: Element): Map<string, Element[]> => {
    const groups = new Map<string, Element[]>()
    for (const child of Array.from(parent.children)) {
      if (SKIP_TAGS.has(child.tagName.toUpperCase())) continue
      const signature = signatureOf(child)
      const group = groups.get(signature)
      if (group) group.push(child)
      else groups.set(signature, [child])
    }
    return groups
  }

  /**
   * Many items, each with several distinct fields and real text, beat long
   * lists of one-word links (navigation, footers). Returns 0 for groups that
   * carry no text.
   */
  const scoreGroup = (items: Element[]): number => {
    let textTotal = 0
    let leafTotal = 0
    const sample = items.slice(0, 50)
    for (const item of sample) {
      textTotal += Math.min(textOf(item).length, 500)
      leafTotal += Math.min(leavesOf(item).length, 12)
    }
    const avgText = textTotal / sample.length
    const avgLeaves = leafTotal / sample.length
    if (avgText < 2) return 0
    return items.length * Math.sqrt(avgText) * Math.max(avgLeaves, 1)
  }

  const findBestGroup = (root: Element): ItemGroup | undefined => {
    const elements = Array.from(root.querySelectorAll('*')).slice(
      0,
      MAX_SCAN_ELEMENTS,
    )
    let best: ItemGroup | undefined
    for (const parent of [root, ...elements]) {
      if (SKIP_TAGS.has(parent.tagName.toUpperCase())) continue
      if (parent.children.length < 3) continue
      for (const [signature, items] of siblingGroups(parent)) {
        if (items.length < 3) continue
        const score = scoreGroup(items)
        if (score > 0 && (!best || score > best.score)) {
          best = { parent, signature, items, score }
        }
      }
    }
    return best
  }

  /** Columns are leaf paths present in at least 40% of items, in table or first-seen order. */
  const recordsFromGroup = (group: ItemGroup): ExtractedDataset => {
    const perItem = group.items.map(leavesOf)
    const counts = new Map<string, number>()
    const firstLeaf = new Map<string, Leaf>()
    for (const leaf of perItem.flat()) {
      counts.set(leaf.key, (counts.get(leaf.key) ?? 0) + 1)
      if (!firstLeaf.has(leaf.key)) firstLeaf.set(leaf.key, leaf)
    }
    const tableColumn = (key: string) => firstLeaf.get(key)?.column ?? 0
    const threshold = Math.max(2, Math.ceil(group.items.length * 0.4))
    const keys = [...firstLeaf.keys()]
      .filter((key) => (counts.get(key) ?? 0) >= threshold)
      .sort((a, b) => tableColumn(a) - tableColumn(b))
      .slice(0, MAX_AUTO_COLUMNS)
    const usedNames = new Map<string, number>()
    const fields: Record<string, ExtractFieldSpec> = {}
    const header = keys.map((key) => {
      const leaf = firstLeaf.get(key) as Leaf
      const base =
        leaf.label.replace(/[^a-zA-Z0-9_-]+/g, '_').replace(/^_+|_+$/g, '') ||
        'field'
      const count = (usedNames.get(base) ?? 0) + 1
      usedNames.set(base, count)
      const name = count === 1 ? base : `${base}_${count}`
      fields[name] = {
        // :scope pins the path to the item's own children, so a deeper
        // element with the same tag/classes cannot be picked up instead.
        selector: leaf.selector === '.' ? '.' : `:scope > ${leaf.selector}`,
        ...(leaf.attr && { attr: leaf.attr }),
      }
      return name
    })
    const rows = perItem.map((leaves) => {
      const byKey = new Map(leaves.map((leaf) => [leaf.key, leaf.value]))
      return keys.map((key) => byKey.get(key) ?? '')
    })
    return {
      name: 'records',
      header,
      rows: rows.slice(0, spec.maxRows),
      totalRows: rows.length,
      source: `${cssPath(group.parent)} > ${selectorForSignature(group.signature)}`,
      fields,
    }
  }

  const auto = (): ExtractPageResult => {
    const root = document.body ?? document.documentElement
    if (!root) return { datasets: [], error: 'The page has no document body.' }
    const best = findBestGroup(root)
    if (!best) {
      return {
        datasets: [],
        error:
          'No repeated item structure found (needs 3+ sibling elements with the same tag and classes). Use mode="records" with an explicit itemSelector.',
      }
    }
    return { datasets: [recordsFromGroup(best)] }
  }

  if (spec.mode === 'tables') return tables(spec.maxTables)
  if (spec.mode === 'records') return records(spec.itemSelector, spec.fields)
  return auto()
}

/**
 * One lazy-load scroll pass: scrolls the page (or its dominant scroll
 * container when the document itself does not scroll) to the bottom and
 * reports its scroll height, so the caller can stop once it stops growing.
 * With `scroll` false it only measures the same target.
 */
export function scrollPassInPage(scroll: boolean): { height: number } {
  const doc = document.scrollingElement ?? document.documentElement
  let target: Element = doc
  if (doc.scrollHeight <= window.innerHeight + 4) {
    let bestRoom = 0
    for (const element of Array.from(document.querySelectorAll('*')).slice(
      0,
      30000,
    )) {
      const room = element.scrollHeight - element.clientHeight
      if (room <= bestRoom) continue
      const overflow = getComputedStyle(element).overflowY
      if (overflow === 'auto' || overflow === 'scroll') {
        target = element
        bestRoom = room
      }
    }
  }
  if (scroll) target.scrollTop = target.scrollHeight
  return { height: target.scrollHeight }
}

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

/** Where a row was read, to tell rows apart while the page scrolls. */
export interface RowMark {
  /** Distance from the start of the scrolled content, in pixels. */
  top: number
  height: number
  /** Its number in the whole list, when the page gives one. */
  index?: number
}

export interface ExtractedDataset {
  name: string
  header: string[]
  rows: string[][]
  /** Rows found before the `maxRows` bound was applied. */
  totalRows: number
  /** Rows the page says the whole grid has, when more than the rendered rows. */
  pageRowCount?: number
  /** Where the data came from: a table description or the item selector. */
  source: string
  /** Auto mode: the element that holds the items, whatever their classes. */
  within?: string
  /** One per row, where the page has a layout. Not part of the result. */
  marks?: RowMark[]
  /**
   * Auto mode: per-column selector/attr, reusable with mode="records". A
   * column that no selector finds (merged cells) is missing.
   */
  fields?: Record<string, ExtractFieldSpec>
}

export interface ExtractPageResult {
  datasets: ExtractedDataset[]
  error?: string
  /** Some text was cut to `maxCellChars` and ends with an ellipsis. */
  truncated?: boolean
  /** Tables or ARIA grids beyond `maxTables` that were not returned. */
  omittedTables?: number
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
  const limit = Math.max(1, spec.maxCellChars)
  const cutValues = new Set<string>()

  const clip = (value: string) => {
    if (value.length <= limit) return value
    const cut = `${value.slice(0, limit - 1)}…`
    cutValues.add(cut)
    return cut
  }
  const squash = (value: string | null | undefined) =>
    (value ?? '').replace(/\s+/g, ' ').trim()
  const controlValue = (control: Element): string => {
    const tag = control.tagName
    if (tag === 'INPUT') {
      const type = (control.getAttribute('type') || 'text').toLowerCase()
      if (type === 'checkbox' || type === 'radio') {
        const live = (control as HTMLInputElement).checked
        const checked =
          typeof live === 'boolean' ? live : control.hasAttribute('checked')
        return checked ? 'checked' : ''
      }
      if (
        [
          'button',
          'submit',
          'reset',
          'image',
          'file',
          'password',
          'hidden',
        ].includes(type)
      ) {
        return ''
      }
      const value = (control as HTMLInputElement).value
      return typeof value === 'string'
        ? value
        : (control.getAttribute('value') ?? '')
    }
    if (tag === 'TEXTAREA') {
      const value = (control as HTMLTextAreaElement).value
      return typeof value === 'string' ? value : (control.textContent ?? '')
    }
    if (tag === 'SELECT') {
      const select = control as HTMLSelectElement
      const options = select.options
        ? Array.from(select.options)
        : Array.from(control.querySelectorAll('option'))
      const hasLiveState = options.some(
        (option) => typeof option.selected === 'boolean',
      )
      let selected = hasLiveState
        ? options.filter((option) => option.selected === true)
        : options.filter((option) => option.hasAttribute('selected'))
      if (selected.length === 0 && !select.multiple && options.length > 0) {
        selected = [options[0]]
      }
      return selected
        .map((option) => squash(option.textContent))
        .filter(Boolean)
        .join(' / ')
    }
    return ''
  }
  /** Text outside form fields: options and typed text are a field's value. */
  const hasTextBesideFields = (element: Element): boolean =>
    Array.from(element.childNodes).some((node) =>
      node.nodeType === 3
        ? squash(node.textContent) !== ''
        : node.nodeType === 1 &&
          !['INPUT', 'SELECT', 'TEXTAREA'].includes(
            (node as Element).tagName,
          ) &&
          hasTextBesideFields(node as Element),
    )
  const textOf = (element: Element): string => {
    const inner = (element as HTMLElement).innerText
    const base = squash(typeof inner === 'string' ? inner : element.textContent)
    if (['INPUT', 'SELECT', 'TEXTAREA'].includes(element.tagName)) {
      return clip(squash(controlValue(element)) || base)
    }
    const controls = Array.from(
      element.querySelectorAll('input,select,textarea'),
    )
    // "12.99" with a quantity box beside it stays "12.99".
    if (controls.length === 0 || (base && hasTextBesideFields(element))) {
      return clip(base)
    }
    const values: string[] = []
    const baseTokens = base.split(/\s+/).filter(Boolean)
    const valueInBase = (value: string): boolean => {
      const tokens = value.split(/\s+/).filter(Boolean)
      if (tokens.length === 0) return false
      for (let i = 0; i + tokens.length <= baseTokens.length; i++) {
        if (tokens.every((token, index) => baseTokens[i + index] === token)) {
          return true
        }
      }
      return false
    }
    for (const control of controls) {
      const value = squash(controlValue(control))
      if (
        value &&
        (control.tagName === 'INPUT' || !valueInBase(value)) &&
        !values.includes(value)
      ) {
        values.push(value)
      }
    }
    return clip(squash([base, ...values].filter(Boolean).join(' ')))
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

  const scrolledBy = new Map<Element, number>()
  /** How far everything around the children of `parent` is scrolled. */
  const scrollAround = (parent: Element | null): number => {
    if (!parent) return 0
    const known = scrolledBy.get(parent)
    if (known !== undefined) return known
    const total = (parent.scrollTop || 0) + scrollAround(parent.parentElement)
    scrolledBy.set(parent, total)
    return total
  }
  const marksOf = (elements: Element[]): { marks?: RowMark[] } => {
    const marks: RowMark[] = []
    for (const element of elements.slice(0, spec.maxRows)) {
      const box = element.getBoundingClientRect?.()
      if (!box) return {}
      const index = Number(
        element.getAttribute('aria-rowindex') ??
          element.getAttribute('aria-posinset'),
      )
      marks.push({
        top: box.top + scrollAround(element.parentElement),
        height: box.height,
        ...(Number.isInteger(index) && index > 0 && { index }),
      })
    }
    return { marks }
  }

  const computedStyle = (node: Element) => {
    if (typeof getComputedStyle === 'function') {
      try {
        return getComputedStyle(node)
      } catch {
        return (node as HTMLElement).style
      }
    }
    return (node as HTMLElement).style
  }
  const inHidden = new Map<Element, boolean>()
  /** Remembered per element: the cells of a long table share their ancestors. */
  const isInHidden = (node: Element): boolean => {
    const known = inHidden.get(node)
    if (known !== undefined) return known
    const style = computedStyle(node)
    const hidden =
      style?.display === 'none' ||
      style?.visibility === 'hidden' ||
      style?.visibility === 'collapse' ||
      node.hasAttribute('hidden') ||
      (node.parentElement !== null && isInHidden(node.parentElement))
    inHidden.set(node, hidden)
    return hidden
  }
  /** An element the page does not draw, or one inside a hidden ancestor. */
  const isHidden = (element: Element): boolean => {
    if (isInHidden(element)) return true
    const rects = (
      element as unknown as { getClientRects?: () => { length: number } }
    ).getClientRects
    if (typeof rects === 'function' && rects.call(element).length === 0) {
      // display:contents draws its children without a box of its own.
      if (computedStyle(element)?.display !== 'contents') return true
    }
    return false
  }
  const isCell = (element: Element) =>
    element.tagName === 'TD' || element.tagName === 'TH'
  const cellsOf = (tr: Element) =>
    Array.from(tr.children).filter((cell) => isCell(cell) && !isHidden(cell))

  /** Expands colspan/rowspan into a rectangular grid so columns line up. */
  const gridFromRows = <T>(
    rows: Element[][],
    read: (cell: Element) => T,
    empty: T,
    sectionEnds?: number[],
  ): T[][] => {
    const grid: T[][] = []
    const pending: Array<{ value: T; left: number } | undefined> = []
    const rowspanOf = (cell: Element, rowIndex: number): number => {
      const raw = cell.getAttribute('rowspan')
      if (raw !== null && raw.trim() !== '' && Number(raw) === 0) {
        const end = sectionEnds?.[rowIndex] ?? rows.length - 1
        return Math.min(Math.max(end - rowIndex + 1, 1), 1000)
      }
      return Math.min(Math.max(Number(raw) || 1, 1), 1000)
    }
    rows.forEach((cells, rowIndex) => {
      if (
        rowIndex > 0 &&
        sectionEnds &&
        sectionEnds[rowIndex - 1] === rowIndex - 1
      )
        pending.length = 0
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
        const rowspan = rowspanOf(cell, rowIndex)
        for (let offset = 0; offset < colspan; offset++) {
          row[column] = value
          pending[column] =
            rowspan > 1 ? { value, left: rowspan - 1 } : undefined
          column += 1
        }
      }
      fillPending()
      // A span to the right of this row's last cell still occupies its column
      // here; leave gaps empty instead of carrying it to the next row.
      for (let index = column + 1; index < pending.length; index++) {
        const span = pending[index]
        if (span && span.left > 0) {
          row[index] = span.value
          span.left -= 1
        }
      }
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
    bodyElements: Element[],
    pageRowCount?: number,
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
    const isFilled = (row: string[]) => row.some((cell) => cell !== '')
    const filled = bodyElements.filter((_, index) => isFilled(bodyRows[index]))
    const rows = bodyRows.filter(isFilled).map((row) => {
      const padded = row.slice(0, width)
      while (padded.length < width) padded.push('')
      return padded
    })
    return {
      name,
      header,
      rows: rows.slice(0, spec.maxRows),
      totalRows: rows.length,
      ...(pageRowCount !== undefined && pageRowCount > rows.length
        ? { pageRowCount }
        : {}),
      source,
      ...marksOf(filled),
    }
  }

  /**
   * Narrow layouts and scrolling tables hide the whole header, and it still
   * names the columns. Used only when it has as many as the page shows.
   */
  const hiddenHeader = (rows: Element[], body: string[][]): string[][] => {
    const isOff = (element: Element) =>
      element.hasAttribute('hidden') ||
      computedStyle(element)?.display === 'none'
    const kept = rows.some((tr) => !isOff(tr))
      ? rows.filter((tr) => !isOff(tr))
      : rows
    const header = gridFromRows(
      kept.map((tr) =>
        Array.from(tr.children).filter((cell) => isCell(cell) && !isOff(cell)),
      ),
      (cell) => clip(squash(cell.textContent)),
      '',
    )
    const width = Math.max(0, ...body.map((row) => row.length))
    return header.every((row) => row.length === width) ? header : []
  }

  const extractHtmlTable = (
    table: Element,
    index: number,
  ): ExtractedDataset | undefined => {
    type TableRow = { tr: Element; inHead: boolean; section: number }
    const groups: Array<{ kind: 'head' | 'body' | 'foot'; rows: TableRow[] }> =
      []
    let section = -1
    let direct: { id: number; rows: TableRow[] } | undefined
    const headRows: Element[] = []
    /** A table without <thead> may hide its header too: its first row. */
    const noteHiddenHeader = (tr: Element) => {
      const cells = Array.from(tr.children).filter(isCell)
      if (
        headRows.length === 0 &&
        groups.every((group) => group.rows.length === 0) &&
        cells.length > 0 &&
        cells.every((cell) => cell.tagName === 'TH')
      ) {
        headRows.push(tr)
      }
    }
    for (const child of Array.from(table.children)) {
      const tag = child.tagName
      if (tag === 'TR') {
        if (isHidden(child)) {
          noteHiddenHeader(child)
          continue
        }
        if (!direct) {
          direct = { id: ++section, rows: [] }
          groups.push({ kind: 'body', rows: direct.rows })
        }
        direct.rows.push({ tr: child, inHead: false, section: direct.id })
      } else if (tag === 'THEAD' || tag === 'TBODY' || tag === 'TFOOT') {
        direct = undefined
        const id = ++section
        const rows: TableRow[] = []
        for (const tr of Array.from(child.children)) {
          if (tr.tagName === 'TR' && tag === 'THEAD') headRows.push(tr)
          if (tr.tagName !== 'TR') continue
          if (isHidden(tr)) {
            if (tag === 'TBODY' && rows.length === 0) noteHiddenHeader(tr)
            continue
          }
          rows.push({ tr, inHead: tag === 'THEAD', section: id })
        }
        groups.push({
          kind: tag === 'THEAD' ? 'head' : tag === 'TFOOT' ? 'foot' : 'body',
          rows,
        })
      }
    }
    // Browsers draw thead first and tfoot last, even when written elsewhere.
    const trs = [
      ...groups.filter((group) => group.kind === 'head'),
      ...groups.filter((group) => group.kind === 'body'),
      ...groups.filter((group) => group.kind === 'foot'),
    ].flatMap((group) => group.rows)
    if (trs.length === 0) return undefined
    const lastInSection = new Map<number, number>()
    trs.forEach(({ section: id }, index) => {
      lastInSection.set(id, index)
    })
    const grid = gridFromRows(
      trs.map(({ tr }) => cellsOf(tr)),
      textOf,
      '',
      trs.map(({ section: id }) => lastInSection.get(id) as number),
    )
    let headerCount = trs.filter(({ inHead }) => inHead).length
    if (headerCount === 0) {
      // No <thead>: leading rows made only of <th> are the header.
      // Rows without a visible cell count along with them, never alone.
      for (let row = 0; row < trs.length - 1; row += 1) {
        const cells = cellsOf(trs[row].tr)
        if (cells.some((cell) => cell.tagName !== 'TH')) break
        if (cells.length > 0) headerCount = row + 1
      }
    }
    const caption = Array.from(table.children).find(
      (child) => child.tagName === 'CAPTION',
    )
    const name =
      squash(caption?.textContent) ||
      squash(table.getAttribute('aria-label')) ||
      `Table ${index + 1}`
    return finishTable(
      name,
      `<table> #${index + 1}`,
      headerCount > 0
        ? grid.slice(0, headerCount)
        : hiddenHeader(headRows, grid),
      grid.slice(headerCount),
      trs.slice(headerCount).map(({ tr }) => tr),
    )
  }

  interface GridRow {
    row: Element
    cells: Element[]
  }

  /** A 1-based ARIA position (aria-rowindex, aria-colindex), if it is valid. */
  const ariaIndex = (element: Element, name: string): number | undefined => {
    const value = Number(element.getAttribute(name))
    return Number.isInteger(value) && value > 0 ? value : undefined
  }

  /**
   * Grids that reuse row elements place them by position, so DOM order is not
   * what the user sees; aria-rowindex is. Rows are sorted only among those
   * with the same parent: a pinned row lives in a container of its own and
   * counts from the start again.
   */
  const inScreenOrder = (rows: GridRow[]): GridRow[] => {
    const slots = new Map<Element | null, number[]>()
    rows.forEach(({ row }, slot) => {
      const own = slots.get(row.parentElement)
      if (own) own.push(slot)
      else slots.set(row.parentElement, [slot])
    })
    const ordered = [...rows]
    for (const own of slots.values()) {
      const indexed = own.map((slot) => ({
        entry: rows[slot],
        index: ariaIndex(rows[slot].row, 'aria-rowindex'),
      }))
      if (indexed.some(({ index }) => index === undefined)) continue
      indexed.sort((a, b) => (a.index ?? 0) - (b.index ?? 0))
      own.forEach((slot, place) => {
        ordered[slot] = indexed[place].entry
      })
    }
    return ordered
  }

  const columnsOf = (cells: Element[]) =>
    cells.map((cell) => ariaIndex(cell, 'aria-colindex'))

  /**
   * A grid with pinned columns renders one row element per pinned area, all
   * with the same aria-rowindex. Joins those parts into the row on screen.
   * Rows that share a column are different rows (a pinned total, say).
   */
  const joinParts = (rows: GridRow[]): GridRow[] => {
    const joined: GridRow[] = []
    const latest = new Map<number, GridRow>()
    for (const part of rows) {
      const index = ariaIndex(part.row, 'aria-rowindex')
      const other = index === undefined ? undefined : latest.get(index)
      const taken = columnsOf(other?.cells ?? [])
      const columns = columnsOf(part.cells)
      if (
        other &&
        other.row.parentElement !== part.row.parentElement &&
        ![...taken, ...columns].includes(undefined) &&
        !columns.some((column) => taken.includes(column))
      ) {
        other.cells.push(...part.cells)
        continue
      }
      const row = { row: part.row, cells: [...part.cells] }
      joined.push(row)
      if (index !== undefined) latest.set(index, row)
    }
    return joined
  }

  /**
   * How to read a row's cells into columns: by aria-colindex when every cell
   * of the grid has one, else by count.
   */
  const cellReader = (rows: GridRow[]): ((row: GridRow) => string[]) => {
    const byRow = rows.map(({ cells }) => columnsOf(cells))
    const byCount = byRow.some(
      (columns) =>
        columns.includes(undefined) || new Set(columns).size < columns.length,
    )
    if (byCount) return ({ cells }) => cells.map(textOf)
    const columns = [...new Set(byRow.flat())]
      .filter((column) => column !== undefined)
      .sort((a, b) => a - b)
    return ({ cells }) => {
      const values: string[] = columns.map(() => '')
      const starts = columnsOf(cells)
      cells.forEach((cell, index) => {
        const start = starts[index] ?? 0
        const end = start + (ariaIndex(cell, 'aria-colspan') ?? 1)
        const value = textOf(cell)
        columns.forEach((column, place) => {
          const isOwn = column === start
          const isSpanned =
            column > start && column < end && !starts.includes(column)
          if (isOwn || isSpanned) values[place] = value
        })
      })
      return values
    }
  }

  /** Rows an ARIA grid was read from. */
  const gridRows = new Set<Element>()

  const extractAriaGrid = (
    grid: Element,
    index: number,
  ): ExtractedDataset | undefined => {
    // Nested grids own their own rows; keep only rows whose nearest grid is this one.
    const rows = Array.from(grid.querySelectorAll('[role="row"]')).filter(
      (row) =>
        row.closest('[role="grid"],[role="table"],[role="treegrid"]') ===
          grid && !isHidden(row),
    )
    const cellSelector =
      '[role="columnheader"],[role="rowheader"],[role="cell"],[role="gridcell"]'
    const headerRows: GridRow[] = []
    const bodyRows: GridRow[] = []
    for (const row of rows) {
      const cells = Array.from(row.querySelectorAll(cellSelector)).filter(
        (cell) => cell.closest('[role="row"]') === row && !isHidden(cell),
      )
      if (cells.length === 0) continue
      const isHeader = cells.every(
        (cell) => cell.getAttribute('role') === 'columnheader',
      )
      if (isHeader && bodyRows.length === 0) headerRows.push({ row, cells })
      else bodyRows.push({ row, cells })
    }
    const header = joinParts(headerRows)
    const body = inScreenOrder(joinParts(bodyRows))
    const read = cellReader([...header, ...body])
    const name =
      squash(grid.getAttribute('aria-label')) ||
      `${grid.getAttribute('role')} ${index + 1}`
    const rowCount = Number(grid.getAttribute('aria-rowcount'))
    const pageRowCount =
      Number.isInteger(rowCount) && rowCount > 0
        ? rowCount - header.length
        : undefined
    const dataset = finishTable(
      name,
      `[role=${grid.getAttribute('role')}] #${index + 1}`,
      header.map(read),
      body.map(read),
      body.map(({ row }) => row),
      pageRowCount,
    )
    if (dataset) {
      for (const { row } of [...headerRows, ...bodyRows]) gridRows.add(row)
    }
    return dataset
  }

  /** Whether all that a table shows was read as rows of the grid around it. */
  const isReadAsGrid = (table: Element): boolean => {
    const own = Array.from(table.children)
      .flatMap((child) =>
        child.tagName === 'TR' ? [child] : Array.from(child.children),
      )
      .filter(
        (row) =>
          row.tagName === 'TR' && squash(row.textContent) && !isHidden(row),
      )
    return own.length > 0 && own.every((row) => gridRows.has(row))
  }

  const tables = (maxTables: number): ExtractPageResult => {
    const datasets: ExtractedDataset[] = []
    const ariaGrids = Array.from(
      document.querySelectorAll(
        '[role="grid"],[role="table"],[role="treegrid"]',
      ),
    ).filter((element) => element.tagName !== 'TABLE')
    const gridDatasets: ExtractedDataset[] = []
    ariaGrids.forEach((grid, index) => {
      const dataset = extractAriaGrid(grid, index)
      if (dataset) gridDatasets.push(dataset)
    })
    const htmlTables = Array.from(document.querySelectorAll('table')).filter(
      (table) => !isReadAsGrid(table),
    )
    htmlTables.forEach((table, index) => {
      const dataset = extractHtmlTable(table, index)
      if (dataset) datasets.push(dataset)
    })
    datasets.push(...gridDatasets)
    const kept = datasets.slice(0, maxTables)
    return {
      datasets: kept,
      ...(datasets.length > kept.length && {
        omittedTables: datasets.length - kept.length,
      }),
    }
  }

  const records = (
    itemSelector: string,
    fields: Record<string, ExtractFieldSpec>,
  ): ExtractPageResult => {
    let items: Element[]
    try {
      items = Array.from(document.querySelectorAll(itemSelector)).filter(
        (item) => !isHidden(item),
      )
    } catch {
      return { datasets: [], error: `Invalid itemSelector: ${itemSelector}` }
    }
    if (items.length === 0) return { datasets: [] }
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
          ...marksOf(items),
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
  /** The column a table cell starts in, from 1, counting merged cells; 0 for a hidden one. */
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
    return cellColumns.get(cell) ?? 0
  }
  /** Picks the cell at a position in its row, as the row's cells are written. */
  const nthCell = (position: number) => `:nth-child(${position} of td, th)`
  const allCellsOf = (tr: Element) => Array.from(tr.children).filter(isCell)
  /**
   * One step from an item down to a value: `key` tells which value it is, and
   * is the same with and without hidden parts beside it; `selector` finds it,
   * and CSS counts the hidden ones as well.
   */
  const stepTo = (child: Element): { key: string; selector: string } => {
    const signature = signatureOf(child)
    const step = selectorForSignature(signature)
    const parent = child.parentElement
    if (!parent) return { key: step, selector: step }
    const hasSameSignature = (cell: Element) => signatureOf(cell) === signature
    if (isCell(child)) {
      // Cells of a table inside an item: alike ones are told apart by position.
      const pick = (cells: Element[]) =>
        cells.find(hasSameSignature) === child
          ? step
          : step + nthCell(cells.indexOf(child) + 1)
      return { key: pick(cellsOf(parent)), selector: pick(allCellsOf(parent)) }
    }
    let position = 1
    for (const sibling of Array.from(parent.children)) {
      if (sibling === child) break
      if (signatureOf(sibling) !== signature) continue
      // A visible one alike comes first: that one is the column.
      if (!isHidden(sibling)) return { key: step, selector: step }
      position += 1
    }
    return {
      key: step,
      selector:
        position > 1 ? `${step}:nth-child(${position} of ${step})` : step,
    }
  }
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
    /** From the item down, or from `cell` down when the item is a table row. */
    selector: string
    attr?: string
    label: string
    value: string
    element: Element
    /** The cell of the item it is in, when the item is a table row. */
    cell?: Element
  }

  const leavesOf = (item: Element): Leaf[] => {
    const leaves: Leaf[] = []
    let cell: Element | undefined
    const seen = new Map<string, number>()
    const add = (path: string, leaf: Omit<Leaf, 'key' | 'cell'>) => {
      // What a table cell means is told by its column, not by its class, which
      // often only marks a value (up, down).
      const column = cell ? `${columnOf(cell)}:` : ''
      const base = `${column}${path}@${leaf.attr ?? 'text'}`
      const count = (seen.get(base) ?? 0) + 1
      seen.set(base, count)
      // Repeated identical paths inside one item (two <span>s) cannot be
      // re-selected with querySelector, so only the first is a column.
      if (count > 1) return
      leaves.push({ ...leaf, key: base, ...(cell && { cell }) })
    }
    /** Text, link and image values a single element contributes. */
    const valuesOf = (
      child: Element,
      path: string,
      selector: string,
      label: string,
    ) => {
      const tag = child.tagName.toLowerCase()
      const text = ownText(child)
      if (text) {
        add(path, { selector, label, value: textOf(child), element: child })
      }
      const linkAttr =
        tag === 'a' && child.getAttribute('href')
          ? 'href'
          : tag === 'img' && child.getAttribute('src')
            ? 'src'
            : undefined
      if (linkAttr) {
        add(path, {
          selector,
          attr: linkAttr,
          label: `${label}_${linkAttr === 'href' ? 'link' : 'image'}`,
          value: attrValue(child, linkAttr),
          element: child,
        })
      }
      return text
    }
    /** Options of a closed list have no box, but are the text of the list. */
    const isLeftOut = (child: Element) =>
      child.closest('select') ? isInHidden(child) : isHidden(child)
    const walk = (element: Element, path: string[], steps: string[]) => {
      for (const child of Array.from(element.children)) {
        if (SKIP_TAGS.has(child.tagName.toUpperCase())) continue
        if (child.getAttribute('aria-hidden') === 'true') continue
        if (isLeftOut(child)) continue
        if (element === item) cell = isCell(child) ? child : undefined
        const step = child === cell ? undefined : stepTo(child)
        const childPath = step ? [...path, step.key] : []
        const childSteps = step ? [...steps, step.selector] : []
        const label =
          Array.from(child.classList)[0] || child.tagName.toLowerCase()
        const text = valuesOf(
          child,
          childPath.join(' > '),
          childSteps.join(' > '),
          label,
        )
        // Text already captured for this element covers its inline children.
        if (!text || child.children.length > 0) {
          walk(child, childPath, childSteps)
        }
      }
    }
    const own = ownText(item)
    if (own) {
      add('.', {
        selector: '.',
        label: 'text',
        value: textOf(item),
        element: item,
      })
    }
    walk(item, [], [])
    return leaves
  }

  interface ItemGroup {
    parent: Element
    /** Matches the items among the parent's children. */
    selector: string
    items: Element[]
    score: number
  }

  /** Tags whose siblings are items of one list, whatever their classes. */
  const ITEM_TAGS = new Set(['TR', 'LI', 'ARTICLE'])
  const MAX_KINDS = 20
  const isHeadingRow = (item: Element) => {
    const cells = cellsOf(item)
    return cells.length > 0 && cells.every((cell) => cell.tagName === 'TH')
  }

  /** Siblings with exactly the same tag and classes. */
  interface Variant {
    signature: string
    items: Element[]
    /** What the first of them holds; read only when it is needed. */
    keys?: Set<string>
  }
  const keysOf = (variant: Variant): Set<string> => {
    variant.keys ??= new Set(leavesOf(variant.items[0]).map(({ key }) => key))
    return variant.keys
  }
  /** Whether both hold mostly the same fields, or the same cells of a table. */
  const isAlike = (a: Variant, b: Variant): boolean => {
    const [first, second] = [a.items[0], b.items[0]]
    if (first.tagName === 'TR') {
      if (isHeadingRow(first) !== isHeadingRow(second)) return false
      const width = cellsOf(first).length
      if (width > 0 && width === cellsOf(second).length) return true
    }
    const shared = [...keysOf(a)].filter((key) => keysOf(b).has(key)).length
    const all = keysOf(a).size + keysOf(b).size - shared
    return all > 0 && shared * 2 >= all
  }
  const isRelated = (a: Variant, b: Variant): boolean => {
    const [first, second] = [a.items[0], b.items[0]]
    if (first.tagName !== second.tagName) return false
    if (ITEM_TAGS.has(first.tagName)) return true
    // Classes in turn (odd, even) leave several items of each.
    if (a.items.length > 1 && b.items.length > 1) return true
    return Array.from(first.classList).some((name) =>
      second.classList.contains(name),
    )
  }

  /**
   * A selector for the items among the parent's children: what they share,
   * without the siblings that share it too, or else each way they are written.
   */
  const childSelector = (
    siblings: Element[],
    variants: Variant[],
    items: Set<Element>,
  ): string => {
    const signatures = variants.map(({ signature }) => signature)
    if (signatures.length === 1) return selectorForSignature(signatures[0])
    const [tag, ...classes] = signatures[0].split('.')
    const names = classes.filter((name) =>
      signatures.every((each) => each.split('.').slice(1).includes(name)),
    )
    const shared = selectorForSignature([tag, ...names].join('.'))
    const others = siblings.filter(
      (each) => !items.has(each) && each.matches(shared),
    )
    if (others.length === 0) return shared
    const listOf = (each: string[]) =>
      [...new Set(each)].map(selectorForSignature).join(', ')
    const choices = [
      `${shared}:not(${listOf(others.map(signatureOf))})`,
      `:is(${listOf(signatures)})`,
    ]
    const exact = choices.find((selector) =>
      siblings.every((each) => each.matches(selector) === items.has(each)),
    )
    return exact ?? shared
  }

  /**
   * Groups a parent's children into kinds of items; groups of 3+ are item
   * candidates. Items of one kind often differ in a class (odd, first, sale,
   * post-101), so siblings with other classes join when they hold the same.
   */
  const siblingGroups = (
    parent: Element,
  ): Array<Pick<ItemGroup, 'selector' | 'items'>> => {
    const variants = new Map<string, Variant>()
    const children = Array.from(parent.children).filter(
      (child) =>
        !SKIP_TAGS.has(child.tagName.toUpperCase()) && !isHidden(child),
    )
    for (const child of children) {
      const signature = signatureOf(child)
      const variant = variants.get(signature)
      if (variant) variant.items.push(child)
      else variants.set(signature, { signature, items: [child] })
    }
    const kinds: Variant[][] = []
    const bySize = [...variants.values()].sort(
      (a, b) => b.items.length - a.items.length,
    )
    for (const variant of bySize) {
      const kind = kinds
        .slice(0, MAX_KINDS)
        .find(([main]) => isRelated(main, variant) && isAlike(main, variant))
      if (kind) kind.push(variant)
      else kinds.push([variant])
    }
    return kinds.flatMap((kind) => {
      const members = new Set(kind.flatMap(({ items }) => items))
      if (members.size < 3) return []
      return {
        selector: childSelector(children, kind, members),
        items: children.filter((child) => members.has(child)),
      }
    })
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
      if (isHidden(parent)) continue
      if (parent.children.length < 3) continue
      for (const { selector, items } of siblingGroups(parent)) {
        const score = scoreGroup(items)
        if (score > 0 && (!best || score > best.score)) {
          best = { parent, selector, items, score }
        }
      }
    }
    return best
  }

  /** The value `items` give most often; the first of those that tie. */
  const mostCommon = <T>(items: T[]): T => {
    const counts = new Map<T, number>()
    for (const item of items) counts.set(item, (counts.get(item) ?? 0) + 1)
    return [...counts].reduce((a, b) => (b[1] > a[1] ? b : a))[0]
  }

  /**
   * A selector that finds one column's value in the rows as they are written.
   * CSS cannot count merged cells, so each way to point at the cell is tried
   * on the rows. Undefined when all of them read other columns or miss most
   * cells.
   */
  const rowSelector = (
    rows: Element[],
    leaves: Array<Leaf | undefined>,
  ): string | undefined => {
    const known = leaves.filter((leaf) => leaf !== undefined)
    const cells = known.flatMap((leaf) => leaf.cell ?? [])
    if (cells.length === 0) return undefined
    const column = columnOf(cells[0])
    const placeOf = (cell: Element, fromEnd: boolean) => {
      const siblings = allCellsOf(cell.parentElement ?? cell)
      const index = siblings.indexOf(cell)
      return fromEnd ? siblings.length - index : index + 1
    }
    const first = nthCell(mostCommon(cells.map((cell) => placeOf(cell, false))))
    const last = `:nth-last-child(${mostCommon(cells.map((cell) => placeOf(cell, true)))} of td, th)`
    const inCell = mostCommon(known.map((leaf) => leaf.selector))
    const shared = signatureOf(cells[0])
      .split('.')
      .slice(1)
      .filter((name) => cells.every((cell) => cell.classList.contains(name)))
    const steps = [
      // The class comes before the position: the fields are used on other pages
      // too, where a merged or an added cell moves the cells after it.
      ...(shared.length > 0
        ? [shared.map((name) => `.${escapeIdent(name)}`).join('')]
        : []),
      first,
      selectorForSignature(mostCommon(cells.map(signatureOf))),
      last,
      // Rows with a wide cell stay empty rather than read the wrong one.
      `${first}:not([colspan] ~ *)`,
      `${last}:not([colspan])`,
    ]
    const isOtherColumn = (row: Element, picked: Element) => {
      let cell = picked
      while (cell.parentElement && cell.parentElement !== row) {
        cell = cell.parentElement
      }
      return columnOf(cell) !== column
    }
    let best: { selector: string; score: number } | undefined
    for (const step of steps) {
      const selector = [':scope', step, inCell].filter(Boolean).join(' > ')
      let right = 0
      let wrong = 0
      rows.forEach((row, index) => {
        const picked = row.querySelector(selector)
        if (!picked) return
        if (picked === leaves[index]?.element) right += 1
        else if (
          isOtherColumn(row, picked) &&
          attrValue(picked, known[0].attr)
        ) {
          wrong += 1
        }
      })
      if (right === known.length && wrong === 0) return selector
      // A value of another column is worse than an empty one.
      const score = right - 2 * wrong
      const usable = right * 2 >= known.length && wrong * 10 <= right
      if (usable && score > (best?.score ?? 0)) best = { selector, score }
    }
    return best?.selector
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
    const byKey = perItem.map(
      (leaves) => new Map(leaves.map((leaf) => [leaf.key, leaf])),
    )
    const tableColumn = (key: string) => {
      const cell = firstLeaf.get(key)?.cell
      return cell ? columnOf(cell) : 0
    }
    const threshold = Math.max(2, Math.ceil(group.items.length * 0.4))
    const keys = [...firstLeaf.keys()]
      .filter((key) => (counts.get(key) ?? 0) >= threshold)
      .sort((a, b) => tableColumn(a) - tableColumn(b))
      .slice(0, MAX_AUTO_COLUMNS)
    const usedNames = new Set<string>()
    const fields: Record<string, ExtractFieldSpec> = {}
    const header = keys.map((key) => {
      const leaf = firstLeaf.get(key) as Leaf
      const base =
        leaf.label.replace(/[^a-zA-Z0-9_-]+/g, '_').replace(/^_+|_+$/g, '') ||
        'field'
      let name = base
      let suffix = 2
      while (usedNames.has(name)) name = `${base}_${suffix++}`
      usedNames.add(name)
      // :scope pins the path to the item's own children, so a deeper
      // element with the same tag/classes cannot be picked up instead.
      const selector = leaf.cell
        ? rowSelector(
            group.items,
            byKey.map((leaves) => leaves.get(key)),
          )
        : leaf.selector === '.'
          ? '.'
          : `:scope > ${mostCommon(
              byKey.flatMap((leaves) => leaves.get(key)?.selector ?? []),
            )}`
      if (selector) {
        fields[name] = { selector, ...(leaf.attr && { attr: leaf.attr }) }
      }
      return name
    })
    const rows = byKey.map((leaves) =>
      keys.map((key) => leaves.get(key)?.value ?? ''),
    )
    return {
      name: 'records',
      header,
      rows: rows.slice(0, spec.maxRows),
      totalRows: rows.length,
      source: `${cssPath(group.parent)} > ${group.selector}`,
      within: cssPath(group.parent),
      fields,
      ...marksOf(group.items),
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
          'No repeated item structure found (needs 3+ sibling elements of the same kind). Use mode="records" with an explicit itemSelector.',
      }
    }
    return { datasets: [recordsFromGroup(best)] }
  }

  let result: ExtractPageResult
  if (spec.mode === 'tables') result = tables(spec.maxTables)
  else if (spec.mode === 'records')
    result = records(spec.itemSelector, spec.fields)
  else result = auto()
  const wasCut = (value: string) => cutValues.has(value)
  if (
    result.datasets.some(
      (dataset) =>
        dataset.header.some(wasCut) ||
        dataset.rows.some((row) => row.some(wasCut)),
    )
  )
    result.truncated = true
  return result
}

/** What part of the scrolled content is on screen. */
export interface ScrollPosition {
  height: number
  top: number
  bottom: number
}

/**
 * One lazy-load scroll pass: scrolls the page (or its dominant scroll
 * container when that has more room) down and reports its scroll height, so
 * the caller can stop once it stops growing. `true` moves down in steps of
 * about one window, leaving a frame between them, so a loading marker above
 * a tall footer is on screen at some step. With `move` false it only measures
 * the same target; "top" goes back to the start and "down" moves on by less
 * than a screen, so nothing is skipped.
 */
export async function scrollPassInPage(
  move: boolean | 'top' | 'down',
): Promise<ScrollPosition> {
  const doc = document.scrollingElement ?? document.documentElement
  let target: Element = doc
  const viewportHeight = window.innerHeight || doc.clientHeight || 0
  let bestRoom = Math.max(0, doc.scrollHeight - viewportHeight)
  // Only look for an inner scroll box when the page itself scrolls less than
  // a screen; on long pages the page is the target and scanning every
  // element on each poll would cost more than it can save.
  if (bestRoom < viewportHeight) {
    const viewportWidth = window.innerWidth || doc.clientWidth || 0
    for (const element of Array.from(document.querySelectorAll('*')).slice(
      0,
      30000,
    )) {
      const room = element.scrollHeight - element.clientHeight
      if (!(room > bestRoom)) continue
      const style =
        typeof getComputedStyle === 'function'
          ? getComputedStyle(element)
          : undefined
      const overflow = style?.overflowY
      if (overflow !== 'auto' && overflow !== 'scroll') continue
      if (
        style?.display === 'none' ||
        style?.visibility === 'hidden' ||
        style?.visibility === 'collapse'
      )
        continue
      const box = (
        element as unknown as {
          getBoundingClientRect?: () => {
            width: number
            height: number
            top: number
            bottom: number
            left: number
            right: number
          }
        }
      ).getBoundingClientRect
      if (typeof box === 'function') {
        const rect = box.call(element)
        if (
          rect.width <= 0 ||
          rect.height <= 0 ||
          rect.bottom <= 0 ||
          rect.right <= 0 ||
          rect.top >= viewportHeight ||
          (viewportWidth > 0 && rect.left >= viewportWidth)
        )
          continue
      }
      target = element
      bestRoom = room
    }
  }
  const scrollByTop = (top: number) => {
    if (typeof target.scrollTo === 'function') {
      target.scrollTo({ top, behavior: 'instant' })
    } else {
      target.scrollTop = top
    }
  }
  if (move === true) {
    const clientHeight = target.clientHeight || window.innerHeight || 0
    const maxTop = Math.max(0, (target.scrollHeight || 0) - clientHeight)
    const step = Math.max(1, Math.floor(clientHeight * 0.8))
    if (maxTop > 0) {
      const nextFrame = () =>
        new Promise<void>((resolve) => {
          if (typeof requestAnimationFrame === 'function') {
            requestAnimationFrame(() => {
              requestAnimationFrame(() => resolve())
            })
          } else {
            setTimeout(resolve, 0)
          }
        })
      let top = Math.min(Math.max(0, target.scrollTop || 0), maxTop)
      while (top < maxTop) {
        top = Math.min(maxTop, top + step)
        target.scrollTop = top
        await nextFrame()
      }
    } else {
      // Pages without layout still get the scroll assignment (and event).
      target.scrollTop = target.scrollHeight
    }
  } else if (move) {
    const down = target.scrollTop + target.clientHeight * 0.7
    scrollByTop(move === 'top' ? 0 : down)
  }
  const top = target.scrollTop || 0
  const clientHeight = target.clientHeight || window.innerHeight || 0
  return {
    height: target.scrollHeight || 0,
    top,
    bottom: top + clientHeight,
  }
}

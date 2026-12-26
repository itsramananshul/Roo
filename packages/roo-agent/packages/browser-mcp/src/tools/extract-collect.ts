import type { ExtractedDataset, RowMark } from './extract-page'

/**
 * Lists that keep only the items on screen in the page remove the others while
 * it scrolls, so one read at the end sees the last screenful only. This tells
 * such a list from an ordinary one and joins the reads taken along the way.
 */

/** Which list of the page a dataset is, whatever part of it was read. */
const listOf = (dataset: ExtractedDataset) =>
  dataset.within ?? `${dataset.source} ${dataset.name}`

/** Image addresses often change once an image comes on screen. */
const isImage = (dataset: ExtractedDataset, name: string) =>
  dataset.fields?.[name]?.attr === 'src'

const overlaps = (a: RowMark, b: RowMark) =>
  a.top < b.top + b.height && b.top < a.top + a.height

/**
 * Whether rows of `before` are gone from the page: the row is not in `after`,
 * and nothing stands where it was. A row that only changed (a price, a
 * placeholder that has loaded) still has something in its place.
 */
export function rowsWereDropped(
  before: ExtractedDataset[],
  after: ExtractedDataset[],
): boolean {
  return before.some((old) => {
    const now = after.find((each) => listOf(each) === listOf(old))
    if (!now) return false
    const textOf = (dataset: ExtractedDataset, row: string[]) =>
      row.filter((_, i) => !isImage(dataset, dataset.header[i])).join('\n')
    const present = new Set(now.rows.map((row) => textOf(now, row)))
    const places = now.marks ?? []
    return old.rows.some((row, index) => {
      const mark = old.marks?.[index]
      if (!mark || mark.height <= 0 || places.length === 0) return false
      if (present.has(textOf(old, row))) return false
      return !places.some((place) => overlaps(mark, place))
    })
  })
}

interface CollectedRow {
  /** Undefined where the read that found the row had no such column. */
  cells: Array<string | undefined>
  index?: number
}

interface CollectedList {
  first: ExtractedDataset
  /** Column name plus which of the columns with that name it is. */
  columns: string[]
  header: string[]
  images: Set<number>
  fields: ExtractedDataset['fields']
  rows: CollectedRow[]
  grew: boolean
}

const isBlankImage = (value: string) => !value || value.startsWith('data:')

/** Joins reads of the same lists, taken from the top down, without repeats. */
export class RowCollector {
  private readonly lists = new Map<string, CollectedList>()

  add(datasets: ExtractedDataset[]): void {
    for (const dataset of datasets) {
      const key = listOf(dataset)
      const known = this.lists.get(key)
      const list = known ?? {
        first: dataset,
        columns: [],
        header: [],
        images: new Set<number>(),
        fields: undefined,
        rows: [],
        grew: false,
      }
      this.lists.set(key, list)
      const before = list.rows.length
      this.merge(list, dataset)
      if (known && list.rows.length > before) list.grew = true
    }
  }

  /** Adds the lists that no earlier read had. */
  addUnseen(datasets: ExtractedDataset[]): void {
    this.add(datasets.filter((dataset) => !this.lists.has(listOf(dataset))))
  }

  /** Whether a list that is still being collected has `maxRows` rows. */
  isFull(maxRows: number): boolean {
    return [...this.lists.values()].some(
      ({ grew, rows }) => grew && rows.length >= maxRows,
    )
  }

  datasets(maxRows: number): ExtractedDataset[] {
    return [...this.lists.values()].map((list) => ({
      name: list.first.name,
      source: list.first.source,
      header: list.header,
      rows: list.rows
        .slice(0, maxRows)
        .map(({ cells }) => list.header.map((_, i) => cells[i] ?? '')),
      totalRows: Math.max(list.rows.length, list.first.totalRows),
      ...(list.fields && { fields: list.fields }),
    }))
  }

  private merge(list: CollectedList, dataset: ExtractedDataset): void {
    const places = this.placeColumns(list, dataset)
    const taken = new Set<CollectedRow>()
    // New rows go behind the row they follow, so a pinned last row stays last.
    let cursor = -1
    let leading: CollectedRow[] = []
    dataset.rows.forEach((values, at) => {
      const row: CollectedRow = { cells: [], index: dataset.marks?.[at]?.index }
      values.forEach((value, i) => {
        row.cells[places[i]] = value
      })
      const isMatch = (known: CollectedRow) =>
        !taken.has(known) && this.isSame(list, known, row)
      let match = list.rows.findIndex(
        (known, i) => i > cursor && isMatch(known),
      )
      if (match < 0) match = list.rows.findIndex(isMatch)
      if (match >= 0) {
        const known = list.rows[match]
        taken.add(known)
        this.complete(list, known, row)
        list.rows.splice(match, 0, ...leading)
        cursor = match + leading.length
        leading = []
      } else if (cursor < 0) {
        leading.push(row)
        taken.add(row)
      } else {
        cursor += 1
        list.rows.splice(cursor, 0, row)
        taken.add(row)
      }
    })
    list.rows.push(...leading)
  }

  /** Finds the collected column of each column read, adding new ones. */
  private placeColumns(
    list: CollectedList,
    dataset: ExtractedDataset,
  ): number[] {
    const counts = new Map<string, number>()
    return dataset.header.map((name) => {
      const count = (counts.get(name) ?? 0) + 1
      counts.set(name, count)
      const column = `${count} ${name}`
      let place = list.columns.indexOf(column)
      if (place < 0) {
        place = list.columns.push(column) - 1
        list.header.push(name)
      }
      if (isImage(dataset, name)) list.images.add(place)
      const field = dataset.fields?.[name]
      if (field && !list.fields?.[name]) {
        list.fields = { ...list.fields, [name]: field }
      }
      return place
    })
  }

  private isSame(
    list: CollectedList,
    known: CollectedRow,
    row: CollectedRow,
  ): boolean {
    if (known.index !== undefined && row.index !== undefined) {
      if (known.index !== row.index) return false
    }
    let compared = false
    for (let i = 0; i < list.header.length; i++) {
      const [a, b] = [known.cells[i], row.cells[i]]
      if (a === undefined || b === undefined) continue
      if (list.images.has(i) && (isBlankImage(a) || isBlankImage(b))) continue
      if (a !== b) return false
      if (a) compared = true
    }
    return compared
  }

  /** Fills in what an earlier read of the row did not have yet. */
  private complete(
    list: CollectedList,
    known: CollectedRow,
    row: CollectedRow,
  ): void {
    for (let i = 0; i < list.header.length; i++) {
      const current = known.cells[i]
      const isMissing =
        current === undefined || (list.images.has(i) && isBlankImage(current))
      if (isMissing && row.cells[i]) known.cells[i] = row.cells[i]
    }
  }
}

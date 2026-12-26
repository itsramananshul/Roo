/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * A long row continues on overflow pages, and every page belongs to one row.
 * In a damaged file two rows can lead to the same page. Believing both would
 * put a piece of one chat into another, so this decides whose page it is.
 */

interface Uses {
  /** Rows whose pages add up to exactly their length. */
  intact: number
  broken: number
}

export class OverflowOwners {
  private readonly uses = new Map<number, Uses>()

  /** `before` are the owners that come first: rows a table still leads to. */
  constructor(private readonly before?: OverflowOwners) {}

  has(page: number): boolean {
    return this.uses.has(page) || this.before?.has(page) === true
  }

  /** Returns false when one of the pages already had an owner. */
  add(pages: Iterable<number>, intact: boolean): boolean {
    let isNew = true
    for (const page of pages) {
      if (this.has(page)) isNew = false
      const uses = this.uses.get(page) ?? { intact: 0, broken: 0 }
      uses[intact ? 'intact' : 'broken'] += 1
      this.uses.set(page, uses)
    }
    return isNew
  }

  /** True when a row that leads to the page is the only one that can own it. */
  belongsTo(page: number, row: { intact: boolean }): boolean {
    if (this.before?.has(page)) return false
    const uses = this.uses.get(page) ?? { intact: 0, broken: 0 }
    return row.intact ? uses.intact <= 1 : uses.intact === 0 && uses.broken <= 1
  }
}

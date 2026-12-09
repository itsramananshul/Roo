/**
 * Working-tab favicon marker: an orange dot on the favicon of every tab the
 * agent is working in, so the tab strip / vertical tab list shows which tabs
 * are in use. The browser UI itself cannot be changed, so the glow content
 * script swaps the page's icon for a canvas copy of it with a dot in the
 * corner, and puts the original back when the tab stops being a working tab.
 *
 * The page's own <link rel="icon"> elements are re-pointed in place (and
 * restored later) rather than shadowed, because Chrome picks among all icon
 * links and a page that later swaps its icon (an SPA unread badge) does so by
 * rewriting its own link. document.title is never touched.
 */

import { type IconCandidate, isIconRel, pickIconSource } from './faviconIcon'

/** Marks the <link> added for a page that declares no icon of its own. */
export const ADDED_LINK_ATTR = 'data-roo-working-icon'

interface LinkState {
  href: string | null
  type: string | null
}

export interface FaviconMarkerDeps {
  document: Document
  pageUrl: () => string
  render: (source: string | null) => Promise<string | null>
  MutationObserver?: typeof MutationObserver
}

/**
 * Applies and removes the mark on one document. `mark` is idempotent (the
 * glow is re-sent after every load); `unmark` puts back every link it changed
 * that the page has not re-pointed since, and removes the link it added.
 */
export class FaviconMarker {
  private marked = false
  private generation = 0
  /** Every icon URL this marker produced, so its own writes are recognised. */
  private readonly produced = new Set<string>()
  private readonly originals = new Map<Element, LinkState>()
  private added: Element | null = null
  private observer: MutationObserver | null = null

  constructor(private readonly deps: FaviconMarkerDeps) {}

  get isMarked(): boolean {
    return this.marked
  }

  async mark(): Promise<void> {
    if (this.marked) return
    this.marked = true
    this.observe()
    await this.apply()
  }

  unmark(): void {
    if (!this.marked) return
    this.marked = false
    this.generation++
    this.observer?.disconnect()
    this.observer = null
    for (const [link, original] of this.originals) {
      // A link the page re-pointed meanwhile already shows the page's icon.
      const href = link.getAttribute('href')
      if (href === null || !this.produced.has(href)) continue
      setOrRemove(link, 'href', original.href)
      setOrRemove(link, 'type', original.type)
    }
    this.originals.clear()
    this.added?.remove()
    this.added = null
    this.produced.clear()
  }

  private pageIconLinks(): Element[] {
    return [...this.deps.document.querySelectorAll('link')].filter(
      (link) => link !== this.added && isIconRel(link.getAttribute('rel')),
    )
  }

  private async apply(): Promise<void> {
    const generation = ++this.generation
    const links = this.pageIconLinks()
    const candidates: IconCandidate[] = []
    for (const link of links) {
      const original = this.originals.get(link)
      const href = original ? original.href : link.getAttribute('href')
      if (!href || this.produced.has(href)) continue
      candidates.push({
        href,
        sizes: link.getAttribute('sizes'),
        type: original ? original.type : link.getAttribute('type'),
      })
    }
    const source = pickIconSource(candidates, this.deps.pageUrl())
    let url: string | null
    try {
      url = await this.deps.render(source)
    } catch {
      url = null
    }
    if (!url || !this.marked || generation !== this.generation) return
    this.produced.add(url)

    for (const link of [...this.originals.keys()]) {
      if (!link.isConnected) this.originals.delete(link)
    }
    const live = links.filter((link) => link.isConnected)
    for (const link of live) {
      if (!this.originals.has(link)) {
        this.originals.set(link, {
          href: link.getAttribute('href'),
          type: link.getAttribute('type'),
        })
      }
      link.setAttribute('href', url)
      link.setAttribute('type', 'image/png')
    }
    if (live.length > 0) {
      this.added?.remove()
      this.added = null
      return
    }
    const head = this.deps.document.head
    if (!head) return
    if (!this.added) {
      this.added = this.deps.document.createElement('link')
      this.added.setAttribute('rel', 'icon')
      this.added.setAttribute(ADDED_LINK_ATTR, '')
    }
    this.added.setAttribute('type', 'image/png')
    this.added.setAttribute('href', url)
    if (!this.added.isConnected) head.appendChild(this.added)
  }

  private observe(): void {
    const Observer = this.deps.MutationObserver ?? globalThis.MutationObserver
    const root =
      this.deps.document.head ?? this.deps.document.documentElement ?? null
    if (!Observer || !root || this.observer) return
    this.observer = new Observer((records) => this.onMutations(records))
    this.observer.observe(root, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['href', 'rel'],
    })
  }

  /** Re-applies when the page adds, removes or re-points an icon link. */
  onMutations(records: readonly MutationRecord[]): void {
    if (!this.marked) return
    let changed = false
    for (const record of records) {
      const relevant =
        record.type === 'attributes'
          ? this.linkAttributeChanged(record)
          : this.linksAddedOrRemoved(record)
      if (relevant) changed = true
    }
    if (changed) void this.apply()
  }

  /** A page write to an icon link; records the page's new href if tracked. */
  private linkAttributeChanged(record: MutationRecord): boolean {
    const link = record.target as Element
    if (link === this.added || link.nodeName !== 'LINK') return false
    if (record.attributeName === 'rel') return true
    const href = link.getAttribute('href')
    // Our own write.
    if (href !== null && this.produced.has(href)) return false
    const original = this.originals.get(link)
    if (original) original.href = href
    return Boolean(original) || isIconRel(link.getAttribute('rel'))
  }

  private linksAddedOrRemoved(record: MutationRecord): boolean {
    let changed = false
    for (const node of record.addedNodes) {
      const element = node as Element
      if (
        element !== this.added &&
        element.nodeName === 'LINK' &&
        isIconRel(element.getAttribute('rel'))
      ) {
        changed = true
      }
    }
    for (const node of record.removedNodes) {
      if (this.originals.delete(node as Element)) changed = true
    }
    return changed
  }
}

function setOrRemove(link: Element, name: string, value: string | null) {
  if (value === null) link.removeAttribute(name)
  else link.setAttribute(name, value)
}

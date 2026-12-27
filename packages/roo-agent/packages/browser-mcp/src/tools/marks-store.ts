import type { BrowserSession } from '@roo/browser-core/core/session'

/**
 * In-memory memory of the latest `screenshot_marks` per page, so `act` can
 * target "mark 7" from the picture the model just looked at.
 *
 * Keyed by the tab's CDP targetId rather than the BrowserSession object: the
 * server wraps the session in a per-call proxy, so object identity does not
 * survive between tool calls, while the targetId is stable for the tab's life.
 * The map is bounded; marks for long-closed tabs simply age out.
 */

export interface PageMark {
  /** The number drawn on the screenshot; equals the snapshot ref number. */
  mark: number
  ref: string
  role: string
  name?: string
  /** Box and center in CSS viewport pixels (what click_at expects). */
  x: number
  y: number
  width: number
  height: number
  centerX: number
  centerY: number
}

export interface PageMarks {
  pageId: number
  url?: string
  /** The document the marks were drawn on; a reload makes a new one. */
  documentId?: string
  /** Where the page was scrolled when the marks were drawn. */
  scrollX?: number
  scrollY?: number
  capturedAt: number
  marks: PageMark[]
}

const MAX_TRACKED_PAGES = 64
const store = new Map<string, PageMarks>()

export function pageMarksKey(session: BrowserSession, pageId: number): string {
  const info = (
    session.pages as {
      getInfo?: (id: number) => { targetId?: string } | undefined
    }
  ).getInfo?.(pageId)
  return info?.targetId ? `target:${info.targetId}` : `page:${pageId}`
}

export function rememberMarks(key: string, marks: PageMarks): void {
  store.delete(key)
  store.set(key, marks)
  while (store.size > MAX_TRACKED_PAGES) {
    const oldest = store.keys().next().value
    if (oldest === undefined) break
    store.delete(oldest)
  }
}

export function latestMarks(key: string): PageMarks | undefined {
  return store.get(key)
}

/** Test seam: forget everything. */
export function clearMarks(): void {
  store.clear()
}

/** The page's current scroll offset, when the session can report it. */
export async function pageScroll(
  session: BrowserSession,
  pageId: number,
): Promise<{ x: number; y: number } | undefined> {
  try {
    const { session: pageSession } = await session.pages.getSession(pageId)
    const { result } = await pageSession.Runtime.evaluate({
      expression: '({x: window.scrollX || 0, y: window.scrollY || 0})',
      returnByValue: true,
      awaitPromise: false,
    })
    const value = result?.value as { x?: unknown; y?: unknown } | undefined
    const x = Number(value?.x)
    const y = Number(value?.y)
    if (!Number.isFinite(x) || !Number.isFinite(y)) return undefined
    return { x, y }
  } catch {
    return undefined
  }
}

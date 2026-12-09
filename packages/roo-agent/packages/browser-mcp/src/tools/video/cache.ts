/**
 * Short-lived memory of expensive `video` work, so the questions an agent
 * asks one after another about the same video ("when does he explain X",
 * then "what is on screen at 14:05", then "chapters") reuse one transcript
 * and one slide scan instead of listening and looking again.
 *
 * Keyed by the page URL, the media source and its length, kept in this
 * process only, for a limited time and a handful of videos.
 */

const TTL_MS = 30 * 60_000
const MAX_ENTRIES = 12

interface Entry<T> {
  value: T
  at: number
}

export class MemoCache<T> {
  private readonly entries = new Map<string, Entry<T>>()

  constructor(
    private readonly ttlMs = TTL_MS,
    private readonly maxEntries = MAX_ENTRIES,
    private readonly now: () => number = Date.now,
  ) {}

  get(key: string): T | undefined {
    const entry = this.entries.get(key)
    if (!entry) return undefined
    if (this.now() - entry.at > this.ttlMs) {
      this.entries.delete(key)
      return undefined
    }
    // Refresh recency.
    this.entries.delete(key)
    this.entries.set(key, entry)
    return entry.value
  }

  set(key: string, value: T): void {
    this.entries.delete(key)
    this.entries.set(key, { value, at: this.now() })
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value
      if (oldest === undefined) break
      this.entries.delete(oldest)
    }
  }

  clear(): void {
    this.entries.clear()
  }
}

/** Identity of one video for the caches. */
export function videoKey(input: {
  pageUrl: string
  src: string
  duration: number | 'live' | null
}): string {
  return `${input.pageUrl}\u0000${input.src}\u0000${input.duration ?? ''}`
}

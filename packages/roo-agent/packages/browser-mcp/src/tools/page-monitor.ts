import type { BrowserSession } from '@roo/browser-core/core/session'
import type { ProtocolApi } from '@roo/cdp-protocol/protocol-api'

/**
 * A dedicated CDP session per page target for passive observation (console,
 * network, WebMCP). It is separate from the page session the other tools use,
 * so enabling Network or WebMCP here never changes how `act`/`snapshot` behave,
 * and attaching a fresh session makes Chromium replay the console history it
 * still holds for the page.
 */

/** Bounds memory: per-page ring buffers and the number of monitored pages. */
export const MONITOR_LIMITS = {
  CONSOLE_ENTRIES: 500,
  CONSOLE_TEXT_CHARS: 2_000,
  NETWORK_ENTRIES: 1_000,
  MONITORED_PAGES: 24,
} as const

export type EventHandler = (params: unknown) => void

/** The raw connection capabilities a monitor needs (CdpBackend provides them). */
export interface MonitorConnection {
  session(sessionId: string): ProtocolApi
  onSessionEvent(
    event: string,
    handler: (params: unknown, sessionId: string) => void,
  ): () => void
}

function monitorConnection(browser: BrowserSession): MonitorConnection {
  const protocol = browser.protocol as unknown as Partial<MonitorConnection>
  if (
    typeof protocol.session !== 'function' ||
    typeof protocol.onSessionEvent !== 'function'
  ) {
    throw new Error(
      'This browser connection cannot observe pages (no session events).',
    )
  }
  return protocol as MonitorConnection
}

export class PageMonitor {
  readonly session: ProtocolApi
  private readonly listeners = new Map<string, Set<EventHandler>>()
  private readonly unsubscribes: (() => void)[] = []
  private readonly enabled = new Set<string>()
  private readonly pins = new Set<string>()
  private readonly activeChecks: (() => boolean)[] = []
  closed = false

  constructor(
    private readonly connection: MonitorConnection,
    readonly targetId: string,
    readonly sessionId: string,
    readonly epoch: number,
  ) {
    this.session = connection.session(sessionId)
  }

  /** Subscribes to an event on this monitor session only. */
  on(event: string, handler: EventHandler): () => void {
    let set = this.listeners.get(event)
    if (!set) {
      set = new Set()
      this.listeners.set(event, set)
      this.unsubscribes.push(
        this.connection.onSessionEvent(event, (params, sessionId) => {
          if (sessionId !== this.sessionId) return
          for (const listener of this.listeners.get(event) ?? []) {
            listener(params)
          }
        }),
      )
    }
    set.add(handler)
    return () => set.delete(handler)
  }

  /** Runs a domain's enable command once per monitor session. */
  async enableOnce(key: string, enable: () => Promise<unknown>): Promise<void> {
    if (this.enabled.has(key)) return
    await enable()
    this.enabled.add(key)
  }

  markDisabled(key: string): void {
    this.enabled.delete(key)
  }

  /** Pinned monitors hold active tool state and are not evicted. */
  setPinned(key: string, pinned: boolean): void {
    if (pinned) this.pins.add(key)
    else this.pins.delete(key)
  }

  get pinned(): boolean {
    return this.pins.size > 0
  }

  /** Keeps this monitor from being dropped for capacity while `check()` is true. */
  keepWhile(check: () => boolean): void {
    this.activeChecks.push(check)
  }

  hasActiveWork(): boolean {
    return this.activeChecks.some((check) => check())
  }

  dispose(): void {
    this.closed = true
    for (const unsubscribe of this.unsubscribes) unsubscribe()
    this.unsubscribes.length = 0
    this.listeners.clear()
    this.activeChecks.length = 0
  }
}

interface MonitorRegistry {
  monitors: Map<string, PageMonitor>
  pending: Map<string, Promise<PageMonitor>>
  detachUnsubscribe?: () => void
}

const registries = new WeakMap<object, MonitorRegistry>()
/** Per-monitor extension state (console buffer, network capture...). */
const extensions = new WeakMap<PageMonitor, Map<string, unknown>>()

function registryFor(browser: BrowserSession): MonitorRegistry {
  const key = browser.protocol as object
  let registry = registries.get(key)
  if (!registry) {
    registry = { monitors: new Map(), pending: new Map() }
    registries.set(key, registry)
    const created = registry
    try {
      created.detachUnsubscribe = browser.protocol.Target.on(
        'detachedFromTarget',
        (params) => {
          for (const [targetId, monitor] of created.monitors) {
            if (monitor.sessionId === params.sessionId) {
              monitor.dispose()
              created.monitors.delete(targetId)
            }
          }
        },
      )
    } catch {
      // Test doubles may not expose Target events; stale monitors are then
      // replaced when their epoch or target changes.
    }
  }
  return registry
}

/**
 * Returns (creating on first use) the monitor for a page. `onCreate` runs
 * before any domain is enabled so replayed history is not missed.
 */
export async function getPageMonitor(
  browser: BrowserSession,
  pageId: number,
): Promise<PageMonitor> {
  const { targetId } = await browser.pages.getSession(pageId)
  const registry = registryFor(browser)
  const epoch = browser.connectionEpoch()
  const existing = registry.monitors.get(targetId)
  if (existing && !existing.closed && existing.epoch === epoch) {
    // Refresh LRU order.
    registry.monitors.delete(targetId)
    registry.monitors.set(targetId, existing)
    await evictOverflow(browser, registry, targetId)
    return existing
  }
  if (existing) {
    existing.dispose()
    registry.monitors.delete(targetId)
  }
  const inFlight = registry.pending.get(targetId)
  if (inFlight) return inFlight

  const creation = (async () => {
    const connection = monitorConnection(browser)
    const { sessionId } = await browser.protocol.Target.attachToTarget({
      targetId,
      flatten: true,
    })
    const monitor = new PageMonitor(connection, targetId, sessionId, epoch)
    registry.monitors.set(targetId, monitor)
    if (!(await evictOverflow(browser, registry, targetId))) {
      await dropPageMonitor(browser, monitor).catch(() => {})
      throw new Error(
        `Too many pages (${MONITOR_LIMITS.MONITORED_PAGES}) are being monitored with active routes, capture or traces. Stop one of those before watching another page.`,
      )
    }
    return monitor
  })()
  registry.pending.set(targetId, creation)
  try {
    return await creation
  } finally {
    registry.pending.delete(targetId)
  }
}

async function evictOverflow(
  browser: BrowserSession,
  registry: MonitorRegistry,
  keepTarget: string,
): Promise<boolean> {
  const epoch = browser.connectionEpoch()
  while (registry.monitors.size > MONITOR_LIMITS.MONITORED_PAGES) {
    const entries = [...registry.monitors.entries()].filter(
      ([targetId]) =>
        targetId !== keepTarget && !registry.pending.has(targetId),
    )
    const victim =
      entries.find(
        ([, monitor]) =>
          monitor.epoch !== epoch ||
          (!monitor.pinned && !monitor.hasActiveWork()),
      ) ??
      // Everything is in use. A capture lost here can be started again, a
      // recording trace cannot be repeated.
      entries.find(([, monitor]) => !monitor.hasActiveWork()) ??
      entries[0]
    if (!victim) return false
    await dropPageMonitor(browser, victim[1]).catch(() => {})
  }
  return true
}

/**
 * Forgets a monitor with all state kept on it and detaches its session, which
 * makes Chromium end whatever that session had switched on.
 */
export async function dropPageMonitor(
  browser: BrowserSession,
  monitor: PageMonitor,
): Promise<void> {
  registryFor(browser).monitors.delete(monitor.targetId)
  monitor.dispose()
  await browser.protocol.Target.detachFromTarget({
    sessionId: monitor.sessionId,
  })
}

/** The existing monitor for a page, if any, without attaching a new one. */
export async function existingPageMonitor(
  browser: BrowserSession,
  pageId: number,
): Promise<PageMonitor | undefined> {
  const registry = registries.get(browser.protocol as object)
  if (!registry) return undefined
  const { targetId } = await browser.pages.getSession(pageId)
  const monitor = registry.monitors.get(targetId)
  if (!monitor || monitor.closed) return undefined
  if (monitor.epoch !== browser.connectionEpoch()) {
    monitor.dispose()
    registry.monitors.delete(targetId)
    return undefined
  }
  return monitor
}

/** All live monitors of this connection, oldest first. */
export function livePageMonitors(browser: BrowserSession): PageMonitor[] {
  const registry = registries.get(browser.protocol as object)
  if (!registry) return []
  const epoch = browser.connectionEpoch()
  const live: PageMonitor[] = []
  for (const [targetId, monitor] of registry.monitors) {
    if (monitor.closed || monitor.epoch !== epoch) {
      if (!monitor.closed) monitor.dispose()
      registry.monitors.delete(targetId)
      continue
    }
    live.push(monitor)
  }
  return live
}

/** State attached to a monitor, without creating it. */
export function peekMonitorState<T>(
  monitor: PageMonitor,
  key: string,
): T | undefined {
  return extensions.get(monitor)?.get(key) as T | undefined
}

/**
 * The live monitor for a page target if one exists. Never attaches: a page
 * no tool observed has no state to clean up.
 */
export function findPageMonitor(
  browser: BrowserSession,
  targetId: string,
): PageMonitor | undefined {
  const protocol = browser.protocol as object | undefined
  if (!protocol) return undefined
  const monitor = registries.get(protocol)?.monitors.get(targetId)
  if (!monitor || monitor.closed) return undefined
  return monitor.epoch === browser.connectionEpoch() ? monitor : undefined
}

/** Attaches named state to a monitor, created on first access. */
export function monitorState<T>(
  monitor: PageMonitor,
  key: string,
  create: () => T,
): T {
  let map = extensions.get(monitor)
  if (!map) {
    map = new Map()
    extensions.set(monitor, map)
  }
  if (!map.has(key)) map.set(key, create())
  return map.get(key) as T
}

/** Fixed-capacity FIFO buffer with monotonically increasing sequence numbers. */
export class RingBuffer<T> {
  private items: { seq: number; value: T }[] = []
  private nextSeq = 1
  private droppedCount = 0

  constructor(private readonly capacity: number) {}

  push(value: T): number {
    const seq = this.nextSeq++
    this.items.push({ seq, value })
    if (this.items.length > this.capacity) {
      const overflow = this.items.length - this.capacity
      this.items.splice(0, overflow)
      this.droppedCount += overflow
    }
    return seq
  }

  since(seq: number): { seq: number; value: T }[] {
    return this.items.filter((item) => item.seq > seq)
  }

  all(): { seq: number; value: T }[] {
    return [...this.items]
  }

  get lastSeq(): number {
    return this.nextSeq - 1
  }

  /** Number of entries dropped because of the capacity bound. */
  get dropped(): number {
    return this.droppedCount
  }

  clear(): void {
    this.items = []
  }
}

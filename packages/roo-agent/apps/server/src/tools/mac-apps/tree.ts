/**
 * Accessibility tree compaction and the server-side ref map for `mac_apps`.
 *
 * The JXA walk returns raw AX nodes (role, labels, frame, children). Here
 * they become a short indented outline in which every kept element gets a ref
 * ("e12"). A ref maps back to the element's address (pid, root window or
 * menu bar, path of child indices) plus the role and label the agent saw, so
 * the script can refuse a stale ref. Refs of an app are replaced by its next
 * `tree` call; refs of other apps are untouched.
 */

import type { ElementRoot, ListRow } from './script'

export interface RawAxNode {
  role: string
  subrole?: string
  title?: string
  description?: string
  value?: string | number | boolean
  placeholder?: string
  help?: string
  enabled?: boolean
  focused?: boolean
  selected?: boolean
  x?: number
  y?: number
  w?: number
  h?: number
  /** Only on the walk's root: its path from the window or menu bar. */
  path?: number[]
  /** Children exist that were not read (depth or node cap). */
  more?: boolean
  /** Only on AXRow and AXCell: the texts in it, to recognise it again. */
  rowText?: string
  c?: RawAxNode[]
}

export interface RefTarget {
  pid: number
  appName: string
  bundleId: string
  root: ElementRoot
  path: number[]
  role: string
  subrole?: string
  /** title || description || help || string value, as the agent saw it. */
  label: string
  /** False when the label came only from the element's value, which may change. */
  titleIsName?: boolean
  frame?: { x: number; y: number; w: number; h: number }
  /** The list row it is in (or is): the same button is in every row. */
  row?: ListRow
}

/**
 * The list row of the node at `path`, chosen like the script's rowOf.
 * `outer` is the row around the walked part when only a part was walked.
 */
export function listRowOf(
  root: RawAxNode,
  path: readonly number[],
  outer?: ListRow,
): ListRow | undefined {
  let row = outer
  let node: RawAxNode | undefined = root
  for (let depth = root.path?.length ?? 0; node; depth++) {
    if (node.role === 'AXRow' || (node.role === 'AXCell' && !row)) {
      row = { depth, text: node.rowText }
    }
    if (depth >= path.length) break
    node = node.c?.[path[depth] as number]
  }
  return row
}

/** Containers that only group: hoisted away unless they carry a label. */
const TRANSPARENT_ROLES = new Set([
  'AXGroup',
  'AXSplitGroup',
  'AXLayoutArea',
  'AXLayoutItem',
  'AXUnknown',
  'AXScrollArea',
  'AXMenu',
  'AXList',
])
/** Noise dropped with its subtree (scroll is an action, not a ref). */
const DROPPED_ROLES = new Set([
  'AXScrollBar',
  'AXSplitter',
  'AXGrowArea',
  'AXRuler',
  'AXRulerMarker',
])
const MENU_ROLES = new Set([
  'AXMenuBar',
  'AXMenuBarItem',
  'AXMenu',
  'AXMenuItem',
])
const SHOWN_SUBROLES = new Set([
  'AXSecureTextField',
  'AXSearchField',
  'AXCloseButton',
  'AXMinimizeButton',
  'AXFullScreenButton',
  'AXZoomButton',
  'AXDialog',
  'AXSystemDialog',
  'AXFloatingWindow',
  'AXToggle',
  'AXSwitch',
  'AXTabButton',
  'AXOutlineRow',
  'AXSortButton',
])

const MAX_LABEL = 120
const MAX_VALUE = 200

export function nodeLabel(node: {
  title?: string
  description?: string
  help?: string
  value?: unknown
}): string {
  return (
    node.title ||
    node.description ||
    node.help ||
    (typeof node.value === 'string' ? node.value : '') ||
    ''
  )
}

export function isSecureNode(node: { role?: string; subrole?: string }) {
  return (
    node.subrole === 'AXSecureTextField' || node.role === 'AXSecureTextField'
  )
}

function clip(text: string, max: number): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length > max ? `${flat.slice(0, max)}…` : flat
}

function hidden(node: RawAxNode): boolean {
  return node.w === 0 && node.h === 0 && !MENU_ROLES.has(node.role)
}

function transparent(node: RawAxNode): boolean {
  if (!TRANSPARENT_ROLES.has(node.role)) return false
  return !node.title && !node.description && !node.help
}

/** One outline line, without indentation. */
export function describeNode(node: RawAxNode, ref: string): string {
  const role = node.role.replace(/^AX/, '') || 'Element'
  const sub =
    node.subrole && SHOWN_SUBROLES.has(node.subrole)
      ? `(${node.subrole.replace(/^AX/, '')})`
      : ''
  const secure = isSecureNode(node)
  const parts = [`[${ref}] ${role}${sub}`]
  const label = node.title || node.description || node.help || ''
  if (label) parts.push(JSON.stringify(clip(label, MAX_LABEL)))
  if (node.title && node.description && node.description !== node.title) {
    parts.push(`desc=${JSON.stringify(clip(node.description, MAX_LABEL))}`)
  }
  if (!secure && node.value !== undefined && node.value !== '') {
    const value =
      typeof node.value === 'string' ? node.value : String(node.value)
    if (value !== label) {
      parts.push(
        label || node.role !== 'AXStaticText'
          ? `value=${JSON.stringify(clip(value, MAX_VALUE))}`
          : JSON.stringify(clip(value, MAX_VALUE)),
      )
    }
  }
  if (secure) parts.push('(password field: never typed into)')
  if (node.placeholder) {
    parts.push(`placeholder=${JSON.stringify(clip(node.placeholder, 60))}`)
  }
  if (node.enabled === false) parts.push('disabled')
  if (node.focused) parts.push('focused')
  if (node.selected) parts.push('selected')
  if (
    typeof node.x === 'number' &&
    typeof node.w === 'number' &&
    !MENU_ROLES.has(node.role)
  ) {
    parts.push(`@${node.x},${node.y} ${node.w}x${node.h}`)
  }
  if (node.more) parts.push('(more inside: tree with this ref)')
  return parts.join(' ')
}

export interface CompactOptions {
  /** Most refs to emit; the rest is summarized as a count. */
  maxRefs: number
  /** Called for each kept node, returns its ref. */
  assign: (node: RawAxNode, path: number[]) => string
}

export interface CompactResult {
  lines: string[]
  emitted: number
  /** Kept-worthy nodes left out because maxRefs was reached. */
  omitted: number
}

/**
 * Turns a raw walk into an indented outline. Hidden (0x0, non-menu) nodes and
 * scroll bars are dropped with their subtrees, unlabeled grouping containers
 * are hoisted (their children take their place), menu separators are
 * skipped. Child paths are derived from positions, so `root.path` (or [])
 * anchors them.
 */
export function compactTree(
  root: RawAxNode,
  options: CompactOptions,
): CompactResult {
  const lines: string[] = []
  let emitted = 0
  let omitted = 0
  const visit = (node: RawAxNode, path: number[], depth: number) => {
    if (DROPPED_ROLES.has(node.role) || hidden(node)) return
    const separator =
      node.role === 'AXMenuItem' && !node.title && !node.c?.length
    if (separator) return
    let childDepth = depth
    if (!transparent(node) || depth === 0) {
      if (emitted >= options.maxRefs) {
        omitted++
      } else {
        const ref = options.assign(node, path)
        lines.push(`${'  '.repeat(depth)}- ${describeNode(node, ref)}`)
        emitted++
      }
      childDepth = depth + 1
    }
    node.c?.forEach((child, index) => {
      visit(child, [...path, index], childDepth)
    })
  }
  visit(root, root.path ?? [], 0)
  return { lines, emitted, omitted }
}

const MAX_SESSIONS = 64
const MAX_REFS_PER_SESSION = 8000

/** Where the last screenshot's pixels sit on screen (for image-space clicks). */
export interface ScreenshotGeometry {
  originX: number
  originY: number
  /** Screen points per image pixel. */
  scale: number
  width: number
  height: number
}

/** Per-conversation state: the ref map and the last screenshot's geometry. */
export class MacAppsSession {
  private counter = 0
  private readonly refs = new Map<string, RefTarget>()
  screenshot?: ScreenshotGeometry

  /** Drops every ref of `pid` (a new tree replaces them). */
  resetApp(pid: number): void {
    for (const [ref, target] of this.refs) {
      if (target.pid === pid) this.refs.delete(ref)
    }
  }

  add(target: RefTarget): string {
    const ref = `e${++this.counter}`
    this.refs.set(ref, target)
    // Oldest refs go first when an agent walks many apps.
    while (this.refs.size > MAX_REFS_PER_SESSION) {
      const oldest = this.refs.keys().next().value
      if (oldest === undefined) break
      this.refs.delete(oldest)
    }
    return ref
  }

  get(ref: string): RefTarget | undefined {
    return this.refs.get(ref)
  }

  /** New text for the list row `target` is in, on every ref of that row. */
  setRowText(target: RefTarget, text: string | undefined): void {
    const depth = target.row?.depth
    if (depth === undefined) return
    for (const other of this.refs.values()) {
      if (
        other === target ||
        (other.pid === target.pid &&
          other.root === target.root &&
          other.row?.depth === depth &&
          target.path.slice(0, depth).every((at, i) => other.path[i] === at))
      ) {
        other.row = { depth, text }
      }
    }
  }

  get size(): number {
    return this.refs.size
  }
}

/** Bounded LRU of sessions keyed by conversation id. */
export class MacAppsSessions {
  private readonly sessions = new Map<string, MacAppsSession>()

  get(conversationId: string): MacAppsSession {
    const existing = this.sessions.get(conversationId)
    if (existing) {
      this.sessions.delete(conversationId)
      this.sessions.set(conversationId, existing)
      return existing
    }
    const session = new MacAppsSession()
    this.sessions.set(conversationId, session)
    while (this.sessions.size > MAX_SESSIONS) {
      const oldest = this.sessions.keys().next().value
      if (oldest === undefined) break
      this.sessions.delete(oldest)
    }
    return session
  }
}

export const macAppsSessions = new MacAppsSessions()

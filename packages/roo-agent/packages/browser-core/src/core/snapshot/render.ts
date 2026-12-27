import type { AXNode } from './ax-types'
import { HIDDEN_VALUE_TEXT, isHiddenValue } from './hidden-values'
import type { DocumentId, FrameId, RefMap } from './refs'
import {
  IFRAME_ROLES,
  INTERACTIVE_ROLES,
  POSSIBLE_FRAME_ROLES,
  ROOT_ROLES,
  SKIP_ROLES,
  VALUE_ROLES,
} from './roles'

const MAX_TEXT_NAME_CHARS = 100

export interface IframeStitch {
  /** The element that is, or may be, a frame; used to look up its child frameId. */
  backendNodeId: number
  /** Index of the `- iframe` line within this render's output, for splicing child content. */
  lineIndex: number
  /** Absolute indent depth of the iframe line. */
  depth: number
}

export interface RenderResult {
  text: string
  iframes: IframeStitch[]
}

export interface RenderOptions {
  /** Shared across all frames of a page so refs form one global namespace. */
  refs: RefMap
  frameId?: FrameId
  frameSession?: string
  documentId?: DocumentId
  /** backendNodeId → reasons, from the DOM cursor-augmentation pass. */
  cursorHits?: Map<number, string[]>
  /** Extra indent levels to prepend (used when splicing a child frame under its iframe line). */
  baseDepth?: number
}

/** Renders a CDP accessibility tree into the canonical agent-facing snapshot. */
export function renderSnapshot(
  nodes: AXNode[],
  opts: RenderOptions,
): RenderResult {
  const byId = new Map<string, AXNode>()
  for (const node of nodes) byId.set(node.nodeId, node)

  const base = opts.baseDepth ?? 0
  const lines: string[] = []
  const iframes: IframeStitch[] = []

  const isCursorHit = (node: AXNode): boolean =>
    node.backendDOMNodeId !== undefined &&
    (opts.cursorHits?.has(node.backendDOMNodeId) ?? false)

  const stitchBelowLastLine = (node: AXNode, depth: number): void => {
    if (node.backendDOMNodeId === undefined) return
    iframes.push({
      backendNodeId: node.backendDOMNodeId,
      lineIndex: lines.length - 1,
      depth,
    })
  }

  const visit = (nodeId: string, depth: number): void => {
    const node = byId.get(nodeId)
    if (!node) return

    const role = node.ignored ? undefined : strVal(node.role)
    const name = strVal(node.name)
    const cursorHit = isCursorHit(node)
    // Some clickable elements (empty-alt images, presentational boxes whose
    // parent handles the click) are ignored by Chromium and lose their role.
    const effectiveRole =
      cursorHit && (!role || role === 'none' || role === 'presentation')
        ? 'generic'
        : role

    if (isDropped(effectiveRole, name, cursorHit)) {
      for (const childId of node.childIds ?? []) visit(childId, depth)
      return
    }

    if (role && IFRAME_ROLES.has(role)) {
      let line = `${'  '.repeat(base + depth)}- iframe`
      if (name) line += ` ${JSON.stringify(name)}`
      lines.push(line)
      stitchBelowLastLine(node, base + depth)
      return
    }

    // Chromium names no plain <div>, <li> or <tr>, however clickable it is.
    const textName =
      !name && cursorHit && !INTERACTIVE_ROLES.has(effectiveRole as string)
        ? textInside(node, byId, isCursorHit)
        : ''
    lines.push(
      formatLine(
        node,
        effectiveRole as string,
        { name: name || textName, nameFromText: textName !== '' },
        base + depth,
        opts,
      ),
    )
    const childIds = (node.childIds ?? []).filter((id) => byId.has(id))
    if (childIds.length === 0 && POSSIBLE_FRAME_ROLES.has(role as string)) {
      stitchBelowLastLine(node, base + depth)
    }
    for (const childId of childIds) visit(childId, depth + 1)
  }

  for (const rootId of entryNodeIds(nodes)) visit(rootId, 0)

  return { text: lines.join('\n'), iframes }
}

/** Text inside a clickable box, without that of controls listed under it. */
function textInside(
  box: AXNode,
  byId: ReadonlyMap<string, AXNode>,
  isCursorHit: (node: AXNode) => boolean,
): string {
  let text = ''
  const collect = (nodeId: string): void => {
    const node = byId.get(nodeId)
    if (!node || text.length > MAX_TEXT_NAME_CHARS) return
    const role = node.ignored ? '' : strVal(node.role)
    if (role === 'StaticText') {
      const part = strVal(node.name).replace(/\s+/g, ' ').trim()
      text = `${text} ${isHiddenValue(part) ? HIDDEN_VALUE_TEXT : part}`.trim()
      return
    }
    if (role === 'ListMarker' || INTERACTIVE_ROLES.has(role)) return
    if (role && !SKIP_ROLES.has(role) && isCursorHit(node)) return
    for (const childId of node.childIds ?? []) collect(childId)
  }
  for (const childId of box.childIds ?? []) collect(childId)
  return text.length > MAX_TEXT_NAME_CHARS
    ? `${text.slice(0, MAX_TEXT_NAME_CHARS - 1).trimEnd()}…`
    : text
}

/** Where to begin the walk: document roots if present, else the first node. */
function entryNodeIds(nodes: AXNode[]): string[] {
  const roots = nodes
    .filter((n) => ROOT_ROLES.has(strVal(n.role)))
    .map((n) => n.nodeId)
  if (roots.length > 0) return roots
  return nodes[0] ? [nodes[0].nodeId] : []
}

function isDropped(
  role: string | undefined,
  name: string,
  isCursorHit: boolean,
): boolean {
  if (!role) return true
  if (SKIP_ROLES.has(role) || ROOT_ROLES.has(role)) return true
  // Unnamed generic containers carry no meaning unless they're cursor-interactive.
  if ((role === 'generic' || role === 'group') && !name && !isCursorHit) {
    return true
  }
  return false
}

function formatLine(
  node: AXNode,
  role: string,
  { name, nameFromText }: { name: string; nameFromText: boolean },
  depth: number,
  opts: RenderOptions,
): string {
  let line = `${'  '.repeat(depth)}- ${role}`
  if (name) line += ` ${JSON.stringify(name)}`

  for (const state of formatStates(node)) line += ` [${state}]`

  const backendNodeId = node.backendDOMNodeId
  const cursorReasons =
    backendNodeId !== undefined
      ? opts.cursorHits?.get(backendNodeId)
      : undefined
  const actionable =
    backendNodeId !== undefined &&
    (INTERACTIVE_ROLES.has(role) || cursorReasons !== undefined)

  if (actionable) {
    const ref = opts.refs.mint({
      backendNodeId: backendNodeId as number,
      role,
      name,
      nameFromText,
      documentId: opts.documentId,
      frameId: opts.frameId,
      frameSession: opts.frameSession,
    })
    line += ` [ref=${ref}]`
  }
  if (cursorReasons !== undefined) line += ' [cursor=pointer]'

  if (VALUE_ROLES.has(role)) {
    const value = strVal(node.value)
    if (value) {
      const shown = isHiddenValue(value, Date.now(), role === 'textbox')
        ? HIDDEN_VALUE_TEXT
        : value
      line += `: ${JSON.stringify(shown)}`
    }
  }

  return line
}

function formatStates(node: AXNode): string[] {
  const states: string[] = []
  for (const prop of node.properties ?? []) {
    const v = prop.value.value
    switch (prop.name) {
      case 'checked':
        // CDP reports checked as a tristate string ("true"/"false"/"mixed").
        if (v === true || v === 'true') states.push('checked')
        else if (v === 'mixed') states.push('indeterminate')
        break
      case 'disabled':
        if (v === true) states.push('disabled')
        break
      case 'expanded':
        if (v === true) states.push('expanded')
        else if (v === false) states.push('collapsed')
        break
      case 'required':
        if (v === true) states.push('required')
        break
      case 'pressed':
        if (v === true || v === 'true') states.push('pressed')
        else if (v === 'mixed') states.push('indeterminate')
        break
      case 'selected':
        if (v === true) states.push('selected')
        break
      case 'level':
        states.push(`level=${v}`)
        break
      default:
        break
    }
  }
  return states
}

function strVal(value: AXNode['role']): string {
  const raw = value?.value
  if (typeof raw === 'string') return raw
  if (typeof raw === 'number' || typeof raw === 'boolean') return String(raw)
  return ''
}

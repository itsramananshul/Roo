import type { Observer } from '@roo/browser-core/core/observer/observer'
import type { ProtocolApi } from '@roo/cdp-protocol/protocol-api'
import { z } from 'zod/v4'
import { type ControlHint, collectControlHints } from './control-hints'
import {
  type FindAttributes,
  type FindCandidate,
  parseSnapshotRefs,
  rankCandidates,
  suggestAction,
} from './find-score'
import { defineTool, textResult } from './framework'
import { wrapUntrusted } from './trust-boundary'

const DEFAULT_LIMIT = 5
const MAX_LIMIT = 25
/** Safety bound on the DOM walk used for attribute matching. */
const MAX_DOM_NODES = 100_000

interface DomNode {
  backendNodeId?: number
  nodeType?: number
  nodeName?: string
  nodeValue?: string
  attributes?: string[]
  children?: DomNode[]
  shadowRoots?: DomNode[]
  contentDocument?: DomNode
}

export interface FoundBox {
  x: number
  y: number
  width: number
  height: number
  /** False when the box is outside the current viewport (scroll before acting by coordinates). */
  inViewport: boolean
  /** True when the element sits in a cross-process frame and the box is frame-relative. */
  frameRelative?: boolean
}

export const find = defineTool({
  name: 'find',
  description:
    'Find elements by plain-language description ("the login button", "search box", "basket") without dumping the snapshot. Takes a fresh snapshot, ranks its controls by name, role, placeholder, label, test id, icon (search, trash, heart) and surrounding text (with synonyms like sign in/log in, cart/basket), and returns the top candidates with refs, role, name, box and a suggested `act` call. Deterministic and model-free; refs are valid for `act` immediately. If nothing fits, use snapshot or grep.',
  input: z
    .object({
      page: z.number().int().describe('Page id from `tabs`.'),
      query: z
        .string()
        .min(1)
        .max(500)
        .describe('What to look for, e.g. "add to basket button".'),
      limit: z
        .number()
        .int()
        .min(1)
        .max(MAX_LIMIT)
        .optional()
        .describe(`Max candidates (default ${DEFAULT_LIMIT}).`),
    })
    .strict(),
  annotations: { title: 'Find elements', readOnlyHint: true },
  handler: async (args, ctx) => {
    const observer = ctx.session.observe(args.page)
    const snapshot = await observer.snapshot()
    const lines = parseSnapshotRefs(snapshot.text)
    const { session: pageSession } = await ctx.session.pages.getSession(
      args.page,
    )
    const domByFrame = new Map<string | undefined, DomInfo | undefined>()
    const sessionDom = new Map<ProtocolApi, Promise<DomInfo>>()
    const domForFrame = async (frameId: string | undefined) => {
      try {
        const session =
          frameId === undefined
            ? pageSession
            : await observer.frameSession(frameId)
        let pending = sessionDom.get(session)
        if (!pending) {
          pending = collectDomInfo(session)
          sessionDom.set(session, pending)
        }
        return await pending
      } catch {
        return undefined
      }
    }
    for (const entry of snapshot.refs.byRef.values()) {
      if (domByFrame.has(entry.frameId)) continue
      domByFrame.set(entry.frameId, await domForFrame(entry.frameId))
    }
    // Icon-only controls ("button \"\"") are only findable by the icon they
    // show; the same batched hint pass `snapshot` uses names it.
    const hints = await collectControlHints(observer, snapshot).catch(
      () => new Map<string, ControlHint>(),
    )

    const candidates: FindCandidate[] = []
    let fallbackOrder = lines.size
    for (const entry of snapshot.refs.byRef.values()) {
      const line = lines.get(entry.ref)
      const dom = domByFrame.get(entry.frameId)
      const attrs = dom?.attributes.get(entry.backendNodeId)
      // The snapshot drops plain text, so a row's label ("Red kettle") comes from the DOM.
      const row = dom?.rowText(entry.backendNodeId)
      // Shops often build cards from plain blocks that only a class name marks.
      const card =
        dom?.cardText(entry.backendNodeId) ?? hints.get(entry.ref)?.container
      const context = [
        ...(card ? [card] : []),
        ...(row ? [row] : []),
        ...(line?.context ?? []),
      ]
      const icon = hints.get(entry.ref)?.icon
      const tag = dom?.tagOf(entry.backendNodeId)
      candidates.push({
        ref: entry.ref,
        role: entry.role,
        name: entry.name,
        order: line?.order ?? fallbackOrder++,
        ...(line?.value !== undefined && { value: line.value }),
        ...(line && { states: line.states }),
        ...(context.length > 0 && { context }),
        ...(attrs && { attributes: attrs }),
        ...(icon && { icon }),
        ...(tag && { tag }),
      })
    }

    const ranked = rankCandidates(
      args.query,
      candidates,
      args.limit ?? DEFAULT_LIMIT,
    )
    const viewport = await readViewport(pageSession)
    const results = await Promise.all(
      ranked.map(async (candidate) => {
        const box = await locate(observer, pageSession, candidate.ref, viewport)
        const hint = hints.get(candidate.ref)?.hint
        return {
          ref: candidate.ref,
          role: candidate.role,
          name: candidate.name,
          ...(hint && { hint }),
          score: candidate.score,
          matched: candidate.matched,
          ...(candidate.states?.length && { states: candidate.states }),
          ...(candidate.value !== undefined && { value: candidate.value }),
          ...(box && { box }),
          suggested: suggestAction(candidate, args.page),
        }
      }),
    )

    const origin =
      snapshot.url && snapshot.url !== 'unknown'
        ? snapshot.url
        : (ctx.session.pages.getInfo(args.page)?.url ?? 'unknown')
    if (results.length === 0) {
      return textResult(
        `No element matched "${args.query}" among ${candidates.length} controls. Try other words, snapshot, or grep.`,
        { page: args.page, query: args.query, count: 0, candidates: [] },
      )
    }
    const text = results
      .map((result, index) => {
        const where =
          result.box && !result.box.frameRelative
            ? ` at (${result.box.x},${result.box.y} ${result.box.width}x${result.box.height}${result.box.inViewport ? '' : ', offscreen'})`
            : ''
        const states = result.states ? ` [${result.states.join(', ')}]` : ''
        const hint = result.hint ? ` [hint=${JSON.stringify(result.hint)}]` : ''
        return `${index + 1}. ${result.ref} ${result.role} ${JSON.stringify(result.name)}${states}${hint} score=${result.score}${where} -> act ${JSON.stringify(result.suggested.args)}`
      })
      .join('\n')
    return textResult(wrapUntrusted(text, origin), {
      page: args.page,
      query: args.query,
      count: results.length,
      candidates: results,
    })
  },
})

export interface DomInfo {
  /** backendNodeId → attributes `find` scores. */
  attributes: Map<number, FindAttributes>
  /** Text of the row, list item or article around a node, without the node's own text. */
  rowText: (backendNodeId: number) => string | undefined
  /** The same for the nearest block whose class calls it a card, item or row. */
  cardText: (backendNodeId: number) => string | undefined
  /** Native element tag name of the node. */
  tagOf: (backendNodeId: number) => string | undefined
}

interface IndexedNode {
  node: DomNode
  parent?: number
}

const ROW_TAGS = new Set(['LI', 'TR', 'ARTICLE', 'DT', 'DD'])
const ROW_ROLES = new Set(['row', 'listitem', 'article', 'option', 'treeitem'])
/**
 * A class that ends in card, item or row: "product-card", "ProductCard". Not a
 * part of a card ("card-footer") and not the layout class "flex-row".
 */
const CARD_CLASS =
  /(?:^|[-_])(?:card|item|(?<!flex-)row)$|[a-z0-9](?:Card|Item|Row)$/
const MAX_ROW_DEPTH = 8
/** Bounds one row or card's text while keeping long descriptions searchable. */
const MAX_TEXT_CHARS = 4000

/** Indexes the main frame's DOM in one CDP call: attributes plus row text lookup. */
export async function collectDomInfo(session: ProtocolApi): Promise<DomInfo> {
  const attributes = new Map<number, FindAttributes>()
  const index = new Map<number, IndexedNode>()
  let root: DomNode | undefined
  try {
    const doc = await session.DOM.getDocument({ depth: -1, pierce: true })
    root = doc.root as DomNode
  } catch {
    root = undefined
  }
  const stack: Array<{ node: DomNode; parent?: number }> = root
    ? [{ node: root }]
    : []
  while (stack.length > 0 && index.size < MAX_DOM_NODES) {
    const { node, parent } = stack.pop() as { node: DomNode; parent?: number }
    const id = node.backendNodeId
    if (id !== undefined) {
      index.set(id, { node, parent })
      if (node.attributes?.length) {
        const attrs = pickAttributes(node.attributes)
        if (attrs) attributes.set(id, attrs)
      }
    }
    const inner = [
      ...(node.children ?? []),
      ...(node.shadowRoots ?? []),
      ...(node.contentDocument ? [node.contentDocument] : []),
    ]
    for (let i = inner.length - 1; i >= 0; i--) {
      const child = inner[i] as DomNode
      if (child.nodeType !== 3) stack.push({ node: child, parent: id })
    }
  }
  return {
    attributes,
    rowText: (backendNodeId) => textAround(index, backendNodeId, isRow),
    // A price row inside a card has no words, so the card itself is used.
    cardText: (backendNodeId) =>
      textAround(index, backendNodeId, isCard, /\p{L}/u),
    tagOf: (backendNodeId) => index.get(backendNodeId)?.node.nodeName,
  }
}

/** Text of the nearest matching block; one whose text lacks `needs` is passed over. */
function textAround(
  index: Map<number, IndexedNode>,
  backendNodeId: number,
  matches: (node: DomNode) => boolean,
  needs?: RegExp,
): string | undefined {
  let current = index.get(backendNodeId)?.parent
  for (let depth = 0; current !== undefined && depth < MAX_ROW_DEPTH; depth++) {
    const entry = index.get(current)
    if (!entry) return undefined
    if (matches(entry.node)) {
      const text = textOf(entry.node, backendNodeId)
      if (!needs || needs.test(text)) {
        return text || undefined
      }
    }
    current = entry.parent
  }
  return undefined
}

function isRow(node: DomNode): boolean {
  if (node.nodeName && ROW_TAGS.has(node.nodeName)) return true
  const attrs = node.attributes ?? []
  for (let i = 0; i + 1 < attrs.length; i += 2) {
    if (attrs[i] === 'role' && ROW_ROLES.has(attrs[i + 1] as string))
      return true
  }
  return false
}

function isCard(node: DomNode): boolean {
  const attrs = node.attributes ?? []
  for (let i = 0; i + 1 < attrs.length; i += 2) {
    if (attrs[i] === 'class') {
      return (attrs[i + 1] as string)
        .split(/\s+/)
        .some((name) => CARD_CLASS.test(name))
    }
  }
  return false
}

/** Text in a hidden subtree: hidden/aria-hidden/inert or inline style display/visibility. */
function hiddenNode(node: DomNode): boolean {
  const name = node.nodeName
  if (
    name === 'SCRIPT' ||
    name === 'STYLE' ||
    name === 'NOSCRIPT' ||
    name === 'TEMPLATE'
  )
    return true
  const attrs = node.attributes
  if (!attrs) return false
  for (let i = 0; i + 1 < attrs.length; i += 2) {
    const key = (attrs[i] as string).toLowerCase()
    const value = (attrs[i + 1] as string).toLowerCase()
    if (key === 'hidden' || key === 'inert') return true
    if (key === 'aria-hidden' && value === 'true') return true
    if (
      key === 'style' &&
      /(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*hidden)/.test(value)
    )
      return true
  }
  return false
}

/** Visible-ish text under `node`, skipping the `exclude` subtree, scripts and styles. */
function textOf(node: DomNode, exclude: number): string {
  const parts: string[] = []
  let length = 0
  const visit = (current: DomNode) => {
    if (length >= MAX_TEXT_CHARS || current.backendNodeId === exclude) return
    if (hiddenNode(current)) return
    if (current.nodeType === 3 && current.nodeValue) {
      const value = current.nodeValue.trim()
      if (value) {
        const piece = value.slice(0, MAX_TEXT_CHARS - length)
        parts.push(piece)
        length += piece.length
      }
      return
    }
    for (const child of current.children ?? []) visit(child)
  }
  visit(node)
  return parts.join(' ').replace(/\s+/g, ' ').trim()
}

const ATTRIBUTE_KEYS: Record<string, keyof FindAttributes> = {
  placeholder: 'placeholder',
  title: 'title',
  'aria-label': 'ariaLabel',
  alt: 'alt',
  'data-testid': 'testId',
  'data-test-id': 'testId',
  'data-test': 'testId',
  'data-qa': 'testId',
  'data-cy': 'testId',
  id: 'id',
  name: 'nameAttr',
  type: 'type',
  href: 'href',
}

/** Turns CDP's flat [name, value, ...] attribute list into the fields `find` scores. */
export function pickAttributes(flat: string[]): FindAttributes | undefined {
  let attrs: FindAttributes | undefined
  for (let i = 0; i + 1 < flat.length; i += 2) {
    const key = ATTRIBUTE_KEYS[(flat[i] as string).toLowerCase()]
    const value = (flat[i + 1] as string).trim()
    if (!key || !value) continue
    attrs ??= {}
    attrs[key] ??= value.slice(0, 300)
  }
  return attrs
}

interface ViewportSize {
  width: number
  height: number
}

async function readViewport(
  session: ProtocolApi,
): Promise<ViewportSize | undefined> {
  try {
    const metrics = await session.Page.getLayoutMetrics()
    const viewport = metrics.cssLayoutViewport ?? metrics.layoutViewport
    return { width: viewport.clientWidth, height: viewport.clientHeight }
  } catch {
    return undefined
  }
}

async function locate(
  observer: Observer,
  pageSession: ProtocolApi,
  ref: string,
  viewport: ViewportSize | undefined,
): Promise<FoundBox | undefined> {
  try {
    const { session, backendNodeId } = await observer.resolveRef(ref)
    const quads = await session.DOM.getContentQuads({ backendNodeId })
    const quad = quads.quads?.[0] as unknown as number[] | undefined
    if (!quad || quad.length < 8) return undefined
    return boxFromQuad(
      quad,
      session === pageSession ? viewport : undefined,
      session !== pageSession,
    )
  } catch {
    return undefined
  }
}

/** Axis-aligned CSS-pixel box of a content quad, rounded, with a viewport check. */
export function boxFromQuad(
  quad: number[],
  viewport: ViewportSize | undefined,
  frameRelative = false,
): FoundBox {
  const xs = [quad[0], quad[2], quad[4], quad[6]] as number[]
  const ys = [quad[1], quad[3], quad[5], quad[7]] as number[]
  const left = Math.min(...xs)
  const top = Math.min(...ys)
  const right = Math.max(...xs)
  const bottom = Math.max(...ys)
  const inViewport =
    viewport === undefined
      ? true
      : right > 0 &&
        bottom > 0 &&
        left < viewport.width &&
        top < viewport.height
  return {
    x: Math.round(left),
    y: Math.round(top),
    width: Math.round(right - left),
    height: Math.round(bottom - top),
    inViewport,
    ...(frameRelative && { frameRelative: true }),
  }
}

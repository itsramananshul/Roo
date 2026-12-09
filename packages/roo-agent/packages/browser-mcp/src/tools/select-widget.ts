import {
  getElementCenter,
  jsClick,
  scrollIntoView,
} from '@roo/browser-core/core/input/geometry'
import { dispatchClick } from '@roo/browser-core/core/input/mouse'
import { fetchAxTree } from '@roo/browser-core/core/observer/ax-tree'
import type { AXNode } from '@roo/browser-core/core/snapshot/ax-types'
import type { ProtocolApi } from '@roo/cdp-protocol/protocol-api'

/**
 * Widget-aware `act kind=select`.
 *
 * A native `<select>` is set directly (selectedIndex plus input/change
 * events). Anything else is treated as a custom widget, the way Radix,
 * Headless UI and MUI build them: a `combobox`/`button` that opens a popup
 * whose choices are `role=option` nodes, often portalled to the end of
 * `<body>`, or a `listbox` whose options are already on screen. The widget is
 * opened with a real click, the options are read from the accessibility tree
 * (the same source snapshot refs come from), and the match is clicked like a
 * user would.
 *
 * Every refusal carries a typed code so the agent can react without guessing:
 *   option_not_found  no option matches; `options` lists what is available
 *   ambiguous         several options match; `matches` lists them
 *   not_editable      the control or the matching option is disabled/read-only
 *   malformed_value   the value is empty or cannot be an option label
 */

export type SelectRefusalCode =
  | 'option_not_found'
  | 'ambiguous'
  | 'not_editable'
  | 'malformed_value'

export type SelectOutcome =
  | { ok: true; selected: string; via: 'native' | 'widget' }
  | {
      ok: false
      code: SelectRefusalCode
      message: string
      options?: string[]
      matches?: string[]
    }

export interface SelectChoice {
  label: string
  value?: string
  disabled?: boolean
}

/** Bounds on reading a widget's options: enough for real pickers, never a flood. */
const MAX_LISTED_OPTIONS = 50
const MAX_VALUE_CHARS = 500
/** A popup usually renders within a frame or two; poll briefly for it to open. */
const OPTION_POLL_ATTEMPTS = 10
const OPTION_POLL_MS = 100

/** Validates a requested option value before touching the page. */
export function checkSelectValue(value: string): SelectOutcome | null {
  if (!value.trim()) {
    return refusal('malformed_value', 'act select: value is empty.')
  }
  if (value.length > MAX_VALUE_CHARS || /[\r\n]/.test(value)) {
    return refusal(
      'malformed_value',
      'act select: value must be one option label or value on a single line.',
    )
  }
  return null
}

const normalize = (text: string) =>
  text.replace(/\s+/g, ' ').trim().toLowerCase()

/**
 * Picks the option for `value`: an exact value or label first, then a
 * case/whitespace-insensitive label, then a unique label containing it. Two
 * or more equally good matches are ambiguous rather than "the first one".
 */
export function matchOption(
  options: readonly SelectChoice[],
  value: string,
):
  | { kind: 'match'; index: number }
  | { kind: 'none' }
  | { kind: 'ambiguous'; indexes: number[] } {
  const tiers: Array<(option: SelectChoice) => boolean> = [
    (option) => option.value === value || option.label === value,
    (option) => normalize(option.label) === normalize(value),
    (option) => normalize(option.label).includes(normalize(value)),
  ]
  for (const tier of tiers) {
    const indexes = options
      .map((option, index) => (tier(option) ? index : -1))
      .filter((index) => index >= 0)
    if (indexes.length === 1) return { kind: 'match', index: indexes[0] ?? 0 }
    if (indexes.length > 1) {
      // Identical labels (a list that repeats an entry) are still one choice.
      const labels = new Set(indexes.map((i) => options[i]?.label))
      if (labels.size === 1) return { kind: 'match', index: indexes[0] ?? 0 }
      return { kind: 'ambiguous', indexes }
    }
  }
  return { kind: 'none' }
}

/** Turns a match result into an outcome or the typed refusal for it. */
export function resolveChoice(
  options: readonly SelectChoice[],
  value: string,
): { index: number } | SelectOutcome {
  const match = matchOption(options, value)
  if (match.kind === 'none') {
    return refusal(
      'option_not_found',
      `act select: no option matches "${value}".`,
      { options: listLabels(options) },
    )
  }
  if (match.kind === 'ambiguous') {
    return refusal(
      'ambiguous',
      `act select: "${value}" matches ${match.indexes.length} options; pass the exact label.`,
      {
        matches: match.indexes.map((i) => options[i]?.label ?? ''),
        options: listLabels(options),
      },
    )
  }
  const chosen = options[match.index]
  if (chosen?.disabled) {
    return refusal(
      'not_editable',
      `act select: option "${chosen.label}" is disabled.`,
    )
  }
  return { index: match.index }
}

function listLabels(options: readonly SelectChoice[]): string[] {
  return options.slice(0, MAX_LISTED_OPTIONS).map((option) => option.label)
}

function refusal(
  code: SelectRefusalCode,
  message: string,
  extra: { options?: string[]; matches?: string[] } = {},
): SelectOutcome {
  return { ok: false, code, message, ...extra }
}

/** Reads what kind of control this is, and a native select's options. */
const INSPECT_FN = `function(){
  var el=this,tag=(el.localName||'').toLowerCase();
  var out={tag:tag,role:(el.getAttribute&&el.getAttribute('role'))||'',
    disabled:!!(el.disabled||(el.getAttribute&&el.getAttribute('aria-disabled')==='true')||(el.closest&&el.closest('fieldset[disabled]'))),
    readonly:!!(el.readOnly||(el.getAttribute&&el.getAttribute('aria-readonly')==='true')),
    expanded:el.getAttribute?el.getAttribute('aria-expanded'):null,
    controls:el.getAttribute?(el.getAttribute('aria-controls')||el.getAttribute('aria-owns')||''):''};
  if(tag==='select'){
    out.options=[];
    for(var i=0;i<el.options.length;i++){var o=el.options[i];
      out.options.push({label:(o.label||o.textContent||'').trim(),value:o.value,disabled:!!(o.disabled||(o.parentNode&&o.parentNode.disabled))});}
  }
  return out;
}`

const SELECT_INDEX_FN = `function(i){
  this.selectedIndex=i;
  this.dispatchEvent(new Event('input',{bubbles:true}));
  this.dispatchEvent(new Event('change',{bubbles:true}));
  var o=this.options[i];return o?(o.label||o.textContent||'').trim():null;
}`

interface ControlInfo {
  tag: string
  role: string
  disabled: boolean
  readonly: boolean
  expanded: string | null
  controls: string
  options?: SelectChoice[]
}

interface AxOption extends SelectChoice {
  backendNodeId: number
}

async function callOn(
  session: ProtocolApi,
  backendNodeId: number,
  fn: string,
  args: unknown[] = [],
): Promise<unknown> {
  const resolved = await session.DOM.resolveNode({ backendNodeId })
  const objectId = resolved.object?.objectId
  if (!objectId)
    throw new Error('Element not found in DOM. Take a new snapshot.')
  const result = await session.Runtime.callFunctionOn({
    functionDeclaration: fn,
    objectId,
    returnByValue: true,
    arguments: args.map((value) => ({ value })),
  })
  return result.result?.value
}

function axString(node: AXNode, key: 'role' | 'name'): string {
  const value = node[key]?.value
  return typeof value === 'string' ? value : ''
}

function axFlag(node: AXNode, name: string): boolean {
  const property = (
    node as {
      properties?: Array<{ name: string; value?: { value?: unknown } }>
    }
  ).properties?.find((entry) => entry.name === name)
  return property?.value?.value === true
}

/**
 * Options under the element `scope` (or anywhere in the document), in
 * accessibility-tree order. Reads the full tree and walks it rather than
 * using Accessibility.queryAXTree, which never answers in some Chromium
 * builds (seen live on Roo's 155 build: the request times out).
 */
async function readAxOptions(
  session: ProtocolApi,
  scope: number | undefined,
): Promise<AxOption[]> {
  const nodes = await fetchAxTree(session)
  const byId = new Map(nodes.map((node) => [node.nodeId, node]))
  const roots =
    scope === undefined
      ? nodes.slice(0, 1)
      : nodes.filter((node) => node.backendDOMNodeId === scope)
  const options: AxOption[] = []
  const seen = new Set<string>()
  const visit = (node: AXNode | undefined) => {
    if (!node || seen.has(node.nodeId)) return
    seen.add(node.nodeId)
    if (
      !node.ignored &&
      node.backendDOMNodeId !== undefined &&
      axString(node, 'role') === 'option'
    ) {
      options.push({
        label: axString(node, 'name').trim(),
        disabled: axFlag(node, 'disabled'),
        backendNodeId: node.backendDOMNodeId,
      })
    }
    for (const childId of node.childIds ?? []) visit(byId.get(childId))
  }
  for (const root of roots) visit(root)
  return options
}

/** The element an `aria-controls` id points at, when it is in the document. */
async function controlledElement(
  session: ProtocolApi,
  controls: string,
): Promise<number | undefined> {
  const id = controls.split(/\s+/)[0]
  if (!id) return undefined
  const found = await session.Runtime.evaluate({
    expression: `document.getElementById(${JSON.stringify(id)})`,
  })
  const objectId = found.result?.objectId
  if (!objectId) return undefined
  const described = await session.DOM.describeNode({ objectId })
  await session.Runtime.releaseObject({ objectId }).catch(() => {})
  return described.node?.backendNodeId
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * A real click on an element in its own frame session's coordinates (a
 * portalled popup lives in the same document as its trigger). Falls back to a
 * DOM click when the element has no box.
 */
export async function clickInSession(
  session: ProtocolApi,
  backendNodeId: number,
): Promise<void> {
  await scrollIntoView(session, backendNodeId)
  let point: { x: number; y: number }
  try {
    point = await getElementCenter(session, backendNodeId)
  } catch {
    await jsClick(session, backendNodeId)
    return
  }
  await dispatchClick(session, point.x, point.y, 'left', 1, 0)
}

/** What the select needs from the page besides reading it. */
export interface SelectActions {
  /** Presses a key on the focused element (Escape closes a popup it opened). */
  press: (key: string) => Promise<void>
}

/**
 * Selects `value` in the control at `backendNodeId`. `session` owns the
 * element (its frame's session), so clicks and option reads use it.
 */
export async function selectInControl(
  session: ProtocolApi,
  input: SelectActions,
  backendNodeId: number,
  value: string,
): Promise<SelectOutcome> {
  const malformed = checkSelectValue(value)
  if (malformed) return malformed

  const info = (await callOn(session, backendNodeId, INSPECT_FN)) as
    | ControlInfo
    | undefined
  if (!info) {
    return refusal('not_editable', 'act select: the element is not readable.')
  }
  if (info.disabled || info.readonly) {
    return refusal(
      'not_editable',
      'act select: the control is disabled or read-only.',
    )
  }

  return info.tag === 'select'
    ? selectNative(session, backendNodeId, info, value)
    : selectWidget(session, input, backendNodeId, info, value)
}

async function selectNative(
  session: ProtocolApi,
  backendNodeId: number,
  info: ControlInfo,
  value: string,
): Promise<SelectOutcome> {
  const choice = resolveChoice(info.options ?? [], value)
  if ('ok' in choice) return choice
  const selected = (await callOn(session, backendNodeId, SELECT_INDEX_FN, [
    choice.index,
  ])) as string | null
  return {
    ok: true,
    selected: selected ?? info.options?.[choice.index]?.label ?? value,
    via: 'native',
  }
}

/**
 * Opens a custom widget if needed and polls the accessibility tree for its
 * options. With `aria-controls` the options are read under that element;
 * without it (Radix and MUI portal the popup to the end of <body>) the
 * options are the ones that appeared after opening, so other widgets'
 * options on the page are not mistaken for this one's.
 */
async function openWidgetOptions(
  session: ProtocolApi,
  backendNodeId: number,
  info: ControlInfo,
): Promise<AxOption[]> {
  const before =
    info.controls || info.expanded === 'true'
      ? undefined
      : new Set(
          (await readAxOptions(session, undefined)).map((o) => o.backendNodeId),
        )
  if (info.expanded !== 'true') await clickInSession(session, backendNodeId)
  for (let attempt = 0; attempt < OPTION_POLL_ATTEMPTS; attempt++) {
    const scope = info.controls
      ? await controlledElement(session, info.controls)
      : undefined
    const options = (await readAxOptions(session, scope)).filter(
      (option) => !before?.has(option.backendNodeId),
    )
    if (options.length > 0) return options
    await pause(OPTION_POLL_MS)
  }
  return []
}

async function selectWidget(
  session: ProtocolApi,
  input: SelectActions,
  backendNodeId: number,
  info: ControlInfo,
  value: string,
): Promise<SelectOutcome> {
  const own = await session.Accessibility.getPartialAXTree({
    backendNodeId,
    fetchRelatives: false,
  })
  const self = ((own.nodes ?? []) as AXNode[]).find(
    (node) => node.backendDOMNodeId === backendNodeId,
  )
  if (self && axFlag(self, 'disabled')) {
    return refusal('not_editable', 'act select: the control is disabled.')
  }
  const role = (self && axString(self, 'role')) || info.role

  // A listbox shows its options already; anything else opens a popup first.
  const opened = role !== 'listbox' && info.expanded !== 'true'
  const options =
    role === 'listbox'
      ? await readAxOptions(session, backendNodeId)
      : await openWidgetOptions(session, backendNodeId, info)
  const closePopup = async () => {
    if (opened) await input.press('Escape').catch(() => {})
  }

  if (options.length === 0) {
    await closePopup()
    return refusal(
      'option_not_found',
      `act select: the control showed no options (role ${role || 'unknown'}). Snapshot the page to see how it opens.`,
      { options: [] },
    )
  }
  const choice = resolveChoice(options, value)
  if ('ok' in choice) {
    await closePopup()
    return choice
  }
  const chosen = options[choice.index] as AxOption
  await clickInSession(session, chosen.backendNodeId)
  return { ok: true, selected: chosen.label, via: 'widget' }
}

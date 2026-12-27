import { actingOnPage } from '@roo/browser-core/core/actor'
import {
  focusElement,
  getElementCenter,
  jsClick,
  scrollIntoView,
} from '@roo/browser-core/core/input/geometry'
import { dispatchClick } from '@roo/browser-core/core/input/mouse'
import { fetchAxTree } from '@roo/browser-core/core/observer/ax-tree'
import type { AXNode } from '@roo/browser-core/core/snapshot/ax-types'
import type { ProtocolApi } from '@roo/cdp-protocol/protocol-api'
import { chooseByKeys, LIST_STATE_FN, type ListState } from './select-keys'
import {
  alreadyChosen,
  checkSelectValue,
  refusal,
  resolveChoice,
  type SelectChoice,
  type SelectOutcome,
  type ShownChoice,
  shownNote,
  showsAnother,
} from './select-match'

/**
 * Widget-aware `act kind=select`.
 *
 * A native `<select>` is set directly (its option plus input/change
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

export {
  checkSelectValue,
  matchOption,
  resolveChoice,
  type SelectChoice,
  type SelectOutcome,
  type SelectRefusalCode,
} from './select-match'

/** A popup usually renders within a frame or two; poll briefly for it to open. */
const OPTION_POLL_ATTEMPTS = 10
const OPTION_POLL_MS = 100

/** An option that kept its place this long has stopped moving. */
const SETTLED_MS = 100
/** Longest wait for a popup that keeps moving. */
const SETTLE_LIMIT_MS = 1_500

/**
 * Reads what kind of control this is, and a native select's options. On a
 * combobox input "read-only", as an attribute (Ant Design, Shoelace) or in
 * ARIA (react-select), can just say that nobody can type in it: only opening
 * it shows whether it has a list to choose from.
 */
const INSPECT_FN = `function(){
  var el=this,tag=(el.localName||'').toLowerCase();
  var role=(el.getAttribute&&el.getAttribute('role'))||'';
  var readonly=!!(el.readOnly||(el.getAttribute&&el.getAttribute('aria-readonly')==='true'));
  var typed=tag==='input'&&role==='combobox';
  var out={tag:tag,role:role,
    disabled:!!(el.disabled||(el.getAttribute&&el.getAttribute('aria-disabled')==='true')||(el.closest&&el.closest('fieldset[disabled]'))),
    readonly:readonly&&!typed,untypable:readonly&&typed,
    expanded:el.getAttribute?el.getAttribute('aria-expanded'):null,
    controls:el.getAttribute?(el.getAttribute('aria-controls')||el.getAttribute('aria-owns')||''):''};
  if(tag==='select'){
    out.options=[];
    for(var i=0;i<el.options.length;i++){var o=el.options[i],g=o.parentNode;
      out.options.push({label:(o.label||o.textContent||'').trim(),value:o.value,
        disabled:!!(o.disabled||(g&&g.disabled)),hidden:!!(o.hidden||(g&&g.localName==='optgroup'&&g.hidden)),
        group:g&&g.localName==='optgroup'?(g.label||'').trim():''});}
  }
  return out;
}`

/** A list that takes several choices keeps the ones it has: selectedIndex would clear them. */
const SELECT_INDEX_FN = `function(i){
  if(this.multiple&&this.options[i]) this.options[i].selected=true; else this.selectedIndex=i;
  this.dispatchEvent(new Event('input',{bubbles:true}));
  this.dispatchEvent(new Event('change',{bubbles:true}));
  var o=this.options[i];return o?(o.label||o.textContent||'').trim():null;
}`

/**
 * What the control shows: a native select's chosen labels, else its own text
 * plus the nearest text around its input, where comboboxes put the choice or
 * its chips. The search for that text stops at a label, an open option list or
 * another field. Null for a listbox, whose text is every option.
 */
const SHOWN_FN = `function(){
  var fields='input:not([type=hidden]),select,textarea';
  var clean=function(text){return String(text||'').replace(/\\s+/g,' ').trim()};
  if(!this.isConnected||this.getAttribute('role')==='listbox') return null;
  if(this.localName==='select') return {labels:Array.from(this.selectedOptions).map(function(o){return (o.label||o.textContent||'').trim()})};
  var own=this.localName==='input'||this.localName==='textarea';
  var input=own?this:this.querySelector(fields);
  var text=clean(own?this.value:this.innerText)||clean(input&&input.value);
  var near='';
  for(var box=input&&input.parentElement;box&&!near;box=box.parentElement){
    if(box.localName==='label'||box.querySelector('label,[role=listbox],[role=option]')||box.querySelectorAll(fields).length>1) break;
    near=clean(box.innerText);
  }
  return {text:text.slice(0,200),near:near.slice(0,200)};
}`

interface ControlInfo {
  tag: string
  role: string
  disabled: boolean
  readonly: boolean
  /** A combobox input nobody can type in. */
  untypable?: boolean
  expanded: string | null
  controls: string
  options?: SelectChoice[]
}

interface AxOption extends SelectChoice {
  backendNodeId: number
  /** The list or native select it sits in, when it sits in one. */
  list?: number
  /** Chosen already, in a list that takes several choices. */
  chosen?: boolean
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
    awaitPromise: true,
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
  axParams: { frameId?: string } = {},
): Promise<AxOption[]> {
  const nodes = await fetchAxTree(session, axParams)
  const byId = new Map(nodes.map((node) => [node.nodeId, node]))
  const roots =
    scope === undefined
      ? nodes.slice(0, 1)
      : nodes.filter((node) => node.backendDOMNodeId === scope)
  const options: AxOption[] = []
  const seen = new Set<string>()
  const visit = (
    node: AXNode | undefined,
    parentList?: number,
    inMulti = false,
  ) => {
    if (!node || seen.has(node.nodeId)) return
    seen.add(node.nodeId)
    const holdsOptions = /^(?:listbox|combobox)$/.test(axString(node, 'role'))
    const list = (holdsOptions && node.backendDOMNodeId) || parentList
    const multi = holdsOptions ? axFlag(node, 'multiselectable') : inMulti
    if (
      !node.ignored &&
      node.backendDOMNodeId !== undefined &&
      axString(node, 'role') === 'option'
    ) {
      options.push({
        label: axString(node, 'name').trim(),
        disabled: axFlag(node, 'disabled'),
        backendNodeId: node.backendDOMNodeId,
        ...(list !== undefined && { list }),
        ...(multi && axFlag(node, 'selected') && { chosen: true }),
      })
    }
    for (const childId of node.childIds ?? []) {
      visit(byId.get(childId), list, multi)
    }
  }
  for (const root of roots) visit(root)
  return options
}

async function optionsAtCentre(
  session: ProtocolApi,
  options: readonly AxOption[],
): Promise<Set<number>> {
  const found = new Set<number>()
  await Promise.all(
    options.map(async (option) => {
      const at = await callOn(
        session,
        option.backendNodeId,
        AT_CENTRE_FN,
      ).catch(() => false)
      if (at === true) found.add(option.backendNodeId)
    }),
  )
  return found
}

/** Whether a list element or one of its ancestors is hidden before the click. */
const LIST_HIDDEN_FN = `function(){
  for(var el=this;el&&el.nodeType===1;el=el.parentElement||(el.getRootNode&&el.getRootNode().host)){
    var s=getComputedStyle(el);
    if(s.display==='none'||s.visibility==='hidden'||Number(s.opacity)===0||s.pointerEvents==='none') return true;
  }
  return false;
}`

/**
 * Options in the page before the click that could belong to this control.
 * Native selects and lists another control names are left out, and options
 * in a hidden list need no pre-click probe: they were not visible yet.
 */
async function earlierOptionsState(
  session: ProtocolApi,
  options: AxOption[],
): Promise<{ candidates: AxOption[]; visible: Set<number> }> {
  const owners = new Map<number, unknown>()
  const hidden = new Map<number, boolean>()
  const lists = [
    ...new Set(
      options
        .map((option) => option.list)
        .filter((list): list is number => list !== undefined),
    ),
  ]
  await Promise.all(
    lists.map(async (list) => {
      const [owner, isHidden] = await Promise.all([
        callOn(session, list, LIST_OWNER_FN).catch(() => undefined),
        callOn(session, list, LIST_HIDDEN_FN).catch(() => false),
      ])
      owners.set(list, owner)
      hidden.set(list, isHidden === true)
    }),
  )
  const candidates = options.filter((option) => {
    if (option.list === undefined) return true
    const owner = owners.get(option.list)
    return owner !== 'native' && owner !== 'named'
  })
  const probeBefore = candidates.filter(
    (option) => option.list === undefined || hidden.get(option.list) !== true,
  )
  return {
    candidates,
    visible: await optionsAtCentre(session, probeBefore),
  }
}

/** The element an `aria-controls` id points at in the control's own document. */
async function controlledElement(
  session: ProtocolApi,
  controls: string,
  backendNodeId: number,
): Promise<number | undefined> {
  const id = controls.split(/\s+/)[0]
  if (!id) return undefined
  const resolved = await session.DOM.resolveNode({
    backendNodeId,
  }).catch(() => undefined)
  const objectId = resolved?.object?.objectId
  if (!objectId) return undefined
  const found = await session.Runtime.callFunctionOn({
    objectId,
    functionDeclaration:
      'function(id){return this.ownerDocument.getElementById(id)}',
    arguments: [{ value: id }],
  }).catch(() => undefined)
  await session.Runtime.releaseObject({ objectId }).catch(() => {})
  const foundId = found?.result?.objectId
  if (!foundId) return undefined
  const described = await session.DOM.describeNode({ objectId: foundId })
  await session.Runtime.releaseObject({ objectId: foundId }).catch(() => {})
  return described.node?.backendNodeId
}

/** Whose list this is: a native select's, or one some element points at. */
const LIST_OWNER_FN = `function(){
  if(this.closest('select')) return 'native';
  var id=this.id&&CSS.escape(this.id);
  return id&&this.getRootNode().querySelector('[aria-controls~="'+id+'"],[aria-owns~="'+id+'"]')?'named':'';
}`

/**
 * Leaves out the options that belong to other controls, for a control that
 * does not say which list is its own. Undefined when that stays unclear:
 * several lists were open before this control was touched.
 */
async function ownOptions(
  session: ProtocolApi,
  options: AxOption[],
  opened: boolean,
): Promise<AxOption[] | undefined> {
  const owners = new Map<number | undefined, unknown>()
  for (const { list } of options) {
    if (owners.has(list)) continue
    owners.set(
      list,
      list === undefined ? '' : await callOn(session, list, LIST_OWNER_FN),
    )
  }
  const without = (from: AxOption[], owner: string) =>
    from.filter((option) => owners.get(option.list) !== owner)
  const listCount = (of: AxOption[]) => new Set(of.map((o) => o.list)).size
  const custom = without(options, 'native')
  if (opened || listCount(custom) < 2) return custom
  const unnamed = without(custom, 'named')
  return listCount(unnamed) === 1 ? unnamed : undefined
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/** Whether a list draws only some of its rows, or says it holds more. */
const LIST_SHAPE_FN = `function(){
  var el=this,max=0,opts=el.querySelectorAll?el.querySelectorAll('[role=option]'):[];
  for(var i=0;i<opts.length;i++){var n=parseInt(opts[i].getAttribute('aria-setsize')||'',10);if(n>max)max=n}
  return {scrollable:el.scrollHeight>el.clientHeight+1,setsize:max};
}`

async function hasMoreOptions(
  session: ProtocolApi,
  container: number | undefined,
  readCount: number,
): Promise<boolean> {
  if (container === undefined) return false
  const shape = (await callOn(session, container, LIST_SHAPE_FN).catch(
    () => undefined,
  )) as { scrollable?: boolean; setsize?: number } | undefined
  if (!shape) return false
  return (
    shape.scrollable === true ||
    (typeof shape.setsize === 'number' && shape.setsize > readCount)
  )
}

async function listShowsMore(
  session: ProtocolApi,
  options: AxOption[],
  role: string,
  backendNodeId: number,
): Promise<boolean> {
  if (options.length === 0) return false
  const listId =
    options.find((option) => option.list !== undefined)?.list ??
    (role === 'listbox' ? backendNodeId : undefined)
  return hasMoreOptions(session, listId, options.length)
}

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

/**
 * Waits until an element stops moving. A popup that opens with an animation
 * (Material UI) is in the accessibility tree before it has its size, and a
 * click measured then lands on a neighbouring option or on none. The page
 * itself has to watch, frame by frame: read from outside, an animation can
 * stand still between two reads because no frame was drawn.
 */
const SETTLE_FN = `function(still,limit){
  var el=this;
  return new Promise(function(done){
    var last='',since=0,frames=0;
    setTimeout(done,limit);
    var look=function(){
      var r=el.getBoundingClientRect(),now=[r.left,r.top,r.width,r.height].join(),t=performance.now();
      if(now!==last){last=now;since=t;frames=0}
      if(++frames>3&&t-since>=still) done(); else if(t<end) requestAnimationFrame(look);
    };
    var end=performance.now()+limit;
    look();
  });
}`

/**
 * Whether an element takes up room on the page. One without a size, or cut
 * off by a box around it that has none, has nothing to click: a click at its
 * place reaches whatever lies there. A box without a size does not cut off a
 * popup placed outside its flow, so there the click point decides. The
 * overflow of the page itself applies to the window, not to its own box.
 */
const HAS_ROOM_FN = `function(){
  var self=this,page=self.ownerDocument;
  var big=function(el){var r=el.getBoundingClientRect();return r.width>1&&r.height>1};
  var seen=[self].concat(Array.from(self.querySelectorAll('*'))).find(big);
  if(!seen) return false;
  for(var el=self;el;el=el.assignedSlot||el.parentElement||el.getRootNode().host){
    if(el===self||el===page.body||el===page.documentElement) continue;
    if(getComputedStyle(el).overflow==='visible'||big(el)) continue;
    var r=seen.getBoundingClientRect();
    var hit=self.getRootNode().elementFromPoint(r.left+r.width/2,r.top+r.height/2);
    return !!hit&&self.contains(hit);
  }
  return true;
}`

/** Whether the element is drawn at the centre of its own box (not hidden or covered by a faded parent). */
const AT_CENTRE_FN = `function(){
  var r=this.getBoundingClientRect?this.getBoundingClientRect():null;
  if(!r||r.width<=1||r.height<=1) return false;
  var doc=this.ownerDocument||null;
  if(!doc||typeof doc.elementFromPoint!=='function') return false;
  var hit=doc.elementFromPoint(r.left+r.width/2,r.top+r.height/2);
  return !!hit&&this.contains(hit);
}`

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
  axParams: { frameId?: string } = {},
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

  const native = info.tag === 'select'
  const before = native ? undefined : await readShown(session, backendNodeId)
  const outcome = native
    ? await selectNative(session, backendNodeId, info, value)
    : await selectWidget(session, input, backendNodeId, info, value, axParams)
  if (!outcome.ok || outcome.note) return outcome
  // Clicking an option does not mean the page took it: a control may ignore
  // the choice or put its old value back.
  const giveUpAt = Date.now() + SHOWN_WAIT_MS
  let after: ShownChoice | undefined
  do {
    await pause(SHOWN_DELAY_MS)
    after = await readShown(session, backendNodeId)
  } while (
    showsAnother(outcome.selected, before, after) &&
    Date.now() < giveUpAt
  )
  const note = shownNote(outcome.selected, before, after, outcome.labels)
  return note ? { ...outcome, note } : outcome
}

/** Pages often apply a choice a render later. */
const SHOWN_DELAY_MS = 100
/** How long a control may keep showing something else than the choice. */
const SHOWN_WAIT_MS = 1_000
/**
 * How long one read of the control may take. A choice that opens another page
 * holds the read until that page's server answers.
 */
const SHOWN_LIMIT_MS = 1_000

/** What the control shows, or undefined when the page does not say in time. */
async function readShown(
  session: ProtocolApi,
  backendNodeId: number,
): Promise<ShownChoice | undefined> {
  const shown = callOn(session, backendNodeId, SHOWN_FN).catch(() => undefined)
  const late = pause(SHOWN_LIMIT_MS).then(() => undefined)
  return ((await Promise.race([shown, late])) ?? undefined) as
    | ShownChoice
    | undefined
}

async function selectNative(
  session: ProtocolApi,
  backendNodeId: number,
  info: ControlInfo,
  value: string,
): Promise<SelectOutcome> {
  const choice = resolveChoice(info.options ?? [], value)
  if ('ok' in choice) return choice
  const selected = (await actingOnPage(() =>
    callOn(session, backendNodeId, SELECT_INDEX_FN, [choice.index]),
  )) as string | null
  return {
    ok: true,
    selected: selected ?? info.options?.[choice.index]?.label ?? value,
    via: 'native',
  }
}

/**
 * Opens a custom widget if needed and polls the accessibility tree for its
 * options. With `aria-controls` the options are read under that element once
 * it is on the page. Without it (Radix and MUI portal the popup to the end of
 * <body>) the options are the ones that appeared after opening, so other
 * widgets' options on the page are not mistaken for this one's. Undefined
 * when the widget was open already and several lists could be its own.
 */
async function openWidgetOptions(
  session: ProtocolApi,
  input: SelectActions,
  backendNodeId: number,
  info: ControlInfo,
  axParams: { frameId?: string },
): Promise<AxOption[] | undefined> {
  const opens = info.expanded !== 'true'
  // The click scrolls to the control. Scroll first, or options of another
  // list that this brings into view would seem to have been opened by it.
  if (opens) await scrollIntoView(session, backendNodeId)
  const earlier = opens ? await readAxOptions(session, undefined, axParams) : []
  const before = new Set(earlier.map((o) => o.backendNodeId))
  // Options of a list already in the page but hidden (opacity 0, pointer-events
  // none) are in the tree before and after the click; remember which were
  // already at their own centre so those that became visible can be used.
  const earlierState =
    opens && !info.controls && earlier.length > 0
      ? await earlierOptionsState(session, earlier)
      : { candidates: [], visible: new Set<number>() }
  // react-select keeps an input without a size beside the box it draws.
  const byKey =
    opens &&
    info.untypable &&
    (await callOn(session, backendNodeId, HAS_ROOM_FN)) === false
  if (byKey) {
    await focusElement(session, backendNodeId)
    await input.press('ArrowDown')
  } else if (opens) await clickInSession(session, backendNodeId)
  for (let attempt = 1; attempt <= OPTION_POLL_ATTEMPTS; attempt++) {
    const scope = info.controls
      ? await controlledElement(session, info.controls, backendNodeId)
      : undefined
    if (scope !== undefined) {
      const options = await readAxOptions(session, scope, axParams)
      if (options.length > 0) return options
    } else if (opens || !info.controls || attempt === OPTION_POLL_ATTEMPTS) {
      // An open widget may name a list that is still to come. Only when it
      // never comes is the name wrong.
      const shown = await readAxOptions(session, undefined, axParams)
      const own = await ownOptions(
        session,
        shown.filter((option) => !before.has(option.backendNodeId)),
        opens,
      )
      if (!own) return undefined
      if (own.length > 0) return own
      if (earlierState.candidates.length > 0) {
        const fresh = earlierState.candidates.filter(
          (option) => !earlierState.visible.has(option.backendNodeId),
        )
        const nowAt = await optionsAtCentre(session, fresh)
        const becameVisible = fresh.filter((option) =>
          nowAt.has(option.backendNodeId),
        )
        const ownEarlier = await ownOptions(session, becameVisible, opens)
        if (ownEarlier && ownEarlier.length > 0) return ownEarlier
      }
    }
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
  axParams: { frameId?: string },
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
      ? await readAxOptions(session, backendNodeId, axParams)
      : await openWidgetOptions(session, input, backendNodeId, info, axParams)
  const closePopup = async () => {
    if (opened) await input.press('Escape').catch(() => {})
  }

  if (!options) {
    return refusal(
      'ambiguous',
      'act select: several option lists are open and the control does not say which one is its own. Snapshot the page and click the option by its ref.',
    )
  }
  if (options.length === 0) {
    // No list came: this one cannot be changed either. Without a popup,
    // Escape would close the dialog around it.
    if (info.untypable) {
      return refusal('not_editable', 'act select: the control is read-only.')
    }
    if (opened) {
      const now = (await callOn(session, backendNodeId, INSPECT_FN).catch(
        () => undefined,
      )) as ControlInfo | undefined
      if (now && (now.expanded === 'true' || !now.expanded)) {
        await input.press('Escape').catch(() => {})
      }
    }
    return refusal(
      'option_not_found',
      `act select: the control showed no options (role ${role || 'unknown'}). Snapshot the page to see how it opens.`,
      { options: [] },
    )
  }
  const partial = await listShowsMore(session, options, role, backendNodeId)
  const choice = resolveChoice(options, value, { partial })
  // A listbox was on the page before; a popup may still be opening.
  if (role !== 'listbox') {
    const probe = options['ok' in choice ? 0 : choice.index] as AxOption
    await scrollIntoView(session, probe.backendNodeId)
    await callOn(session, probe.backendNodeId, SETTLE_FN, [
      SETTLED_MS,
      SETTLE_LIMIT_MS,
    ])
    if ((await callOn(session, probe.backendNodeId, HAS_ROOM_FN)) === false) {
      const outcome =
        (await chooseByKeys(
          () =>
            callOn(session, backendNodeId, LIST_STATE_FN) as Promise<ListState>,
          input.press,
          value,
        )) ??
        refusal(
          'option_not_found',
          'act select: the options of this control are not visible on the page, so none was chosen. Snapshot the page and click the row it shows.',
        )
      if (!outcome.ok || outcome.note) await closePopup()
      return outcome
    }
  }
  if ('ok' in choice) {
    await closePopup()
    return choice
  }
  const chosen = options[choice.index] as AxOption
  // Here a click on a chosen option would take it away.
  if (chosen.chosen) {
    await closePopup()
    return alreadyChosen(chosen.label)
  }
  await clickInSession(session, chosen.backendNodeId)
  return {
    ok: true,
    selected: chosen.label,
    via: 'widget',
    labels: options.map((option) => option.label),
  }
}

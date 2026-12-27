import type { AXNode } from '@roo/browser-core/core/snapshot/ax-types'
import type { RefEntry } from '@roo/browser-core/core/snapshot/refs'
import type { ProtocolApi } from '@roo/cdp-protocol/protocol-api'
import { ROW_LIB, rowLabel } from './row'

/**
 * Locator bundles: several independent ways to find one element again on a
 * later visit, so a cached action can be replayed without asking a model.
 *
 * A bundle is recorded when an action runs (an agent's `act` during a
 * playbook or scheduled run, or a human demonstration) and resolved on
 * replay. Resolution tries the CSS selector, then the XPath, then the visible
 * text, and accepts a candidate only when its accessibility role and name
 * still match what was recorded; snapshot refs come from the same
 * accessibility tree, so "the same element" means the same thing to the
 * cache as to the agent. A bundle never holds a typed value.
 */
export interface LocatorRoot {
  /** A shadow root of the host, or the document of an embedded frame. */
  kind: 'shadow' | 'frame'
  /** Selector of the host or frame element in the root around it. */
  css: string
}

export interface LocatorBundle {
  /** Accessibility role and name when recorded (validation target). */
  role: string
  name: string
  /** Generated CSS selector, unique in the document when recorded. */
  css?: string
  /** Absolute XPath from the document root. */
  xpath?: string
  /** Steps into shadow roots or frames to reach the element's own root. */
  rootPath?: LocatorRoot[]
  /** Visible text (trimmed, bounded). */
  text?: string
  tag?: string
  /**
   * Text of the row, list item or card the element is in, when nothing but its
   * place says which of several it is; see row.ts. Never holds typed text.
   */
  row?: string
  /** Viewport box when recorded; a hint for humans, never used to click. */
  bbox?: { x: number; y: number; width: number; height: number }
  /** Page URL shape the element lives on; see urlPatternOf. */
  urlPattern: string
  /**
   * True for a password, one-time-code or payment-card field. Whatever is
   * typed into such a field is never cached or recorded.
   */
  sensitive?: boolean
}

/** Bounds: a bundle is small enough to store thousands of. */
const MAX_TEXT_CHARS = 120
const MAX_NAME_CHARS = 200
const MAX_SELECTOR_CHARS = 1000

/**
 * The URL shape a step applies to: origin and path, with ids (numbers, long
 * hex, UUIDs) replaced by `*`, and no query or fragment. `/orders/8812/edit`
 * and `/orders/9921/edit` are the same step on a different record.
 */
export function urlPatternOf(url: string | undefined): string {
  if (!url) return ''
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return ''
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return `${parsed.protocol}${parsed.pathname}`
  }
  const path = parsed.pathname
    .split('/')
    .map((segment) =>
      /^\d+$/.test(segment) ||
      /^[0-9a-f]{12,}$/i.test(segment) ||
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
        segment,
      )
        ? '*'
        : segment,
    )
    .join('/')
  return `${parsed.origin}${path}`
}

/**
 * True when `url` has the shape `pattern` recorded (an empty pattern matches
 * anything). An id does not stand for a recorded word: a step recorded on
 * `/orders/new` must not run on the existing order `/orders/8812`.
 */
export function urlMatches(pattern: string, url: string | undefined): boolean {
  if (!pattern) return true
  const current = urlPatternOf(url)
  if (current === pattern) return true
  const a = pattern.split('/')
  const b = current.split('/')
  return (
    a.length === b.length &&
    a.every((segment, i) => segment === '*' || segment === b[i])
  )
}

const normalize = (text: string | undefined) =>
  (text ?? '').replace(/\s+/g, ' ').trim().toLowerCase()

/** Names are stored cut to MAX_NAME_CHARS; compare the same part of both. */
const sameBounded = (a: string | undefined, b: string | undefined) =>
  normalize((a ?? '').slice(0, MAX_NAME_CHARS)) ===
  normalize((b ?? '').slice(0, MAX_NAME_CHARS))

/** What an element on the page is now. */
export interface LiveIdentity {
  role: string
  name: string
  /** Visible text; undefined for a field, whose text is what was typed. */
  text?: string
}

/** Roles whose text is their current value. */
const VALUE_ROLES = new Set(['combobox', 'searchbox', 'spinbutton', 'textbox'])

/**
 * Whether an element's live accessibility identity is still the recorded
 * one. The role must match; the name must match when one was recorded. A
 * recorded name that was the element's value (a filled textbox) is not
 * required to match, since the value is not part of identity. An element
 * recorded without a name (a clickable box) must still say the recorded text,
 * unless that text is a value or the driver reports none to compare.
 */
export function matchesIdentity(
  bundle: Pick<LocatorBundle, 'role' | 'name' | 'text'>,
  live: LiveIdentity,
): boolean {
  if (bundle.role && live.role && bundle.role !== live.role) return false
  if (!bundle.name) {
    if (!bundle.text || live.text === undefined) return true
    if (VALUE_ROLES.has(bundle.role)) return true
    return normalize(bundle.text) === normalize(live.text)
  }
  return sameBounded(bundle.name, live.name)
}

/**
 * The identity of a snapshot ref. A name that Roo took from the element's text
 * is left out: the accessible name is empty then, and a replay compares the text.
 */
export function refIdentity(
  entry: Pick<RefEntry, 'role' | 'name' | 'nameFromText'>,
): { role: string; name: string } {
  return { role: entry.role, name: entry.nameFromText ? '' : entry.name }
}

/** One-line human description of the target, for steps and errors. */
export function describeLocator(bundle: LocatorBundle): string {
  const role = bundle.role || bundle.tag || 'element'
  const name = bundle.name || bundle.text
  const target = name ? `${role} "${name.slice(0, 80)}"` : role
  const row = rowLabel(bundle.row, name ?? '')
  return row ? `${target} in the row "${row}"` : target
}

/**
 * Runs on the element. Builds a CSS selector that is unique in its document
 * (stable attributes first, then an nth-of-type path), an absolute XPath, the
 * visible text, the viewport box and, for an element known only by its place,
 * the text of its row. Ids that look generated (long digit
 * runs, React's `:r1:`) are skipped because they change between visits.
 */
export const LOCATOR_FN = `function(maxText){
  var el=this,doc=el.ownerDocument||document;
  ${ROW_LIB}
  function esc(s){return (window.CSS&&CSS.escape)?CSS.escape(s):String(s).replace(/[^a-zA-Z0-9_-]/g,function(c){return '\\\\'+c})}
  function scopeOf(node){
    var root=node.getRootNode?node.getRootNode():null;
    return (root&&root.querySelectorAll)?root:(node.ownerDocument||document);
  }
  function uniq(sel,scope){try{return scope.querySelectorAll(sel).length===1}catch(e){return false}}
  function stableId(id){return id&&!/\\d{3,}|^\\d|[:]/.test(id)&&id.length<64}
  function cssIn(target,scope){
    var tag=target.localName;
    if(stableId(target.id)){var s='#'+esc(target.id);if(uniq(s,scope))return s}
    var attrs=['data-testid','data-test','data-qa','data-cy','name','aria-label','placeholder','title','href','type'];
    for(var i=0;i<attrs.length;i++){var v=target.getAttribute&&target.getAttribute(attrs[i]);
      if(v&&v.length<100){var q=tag+'['+attrs[i]+'="'+v.replace(/\\\\/g,'\\\\\\\\').replace(/"/g,'\\\\"')+'"]';if(uniq(q,scope))return q}}
    var parts=[],cur=target,rootEl=scope.nodeType===9?scope.documentElement:null;
    while(cur&&cur.nodeType===1&&cur!==rootEl){
      var t=cur.localName,part=t;
      if(cur!==target&&stableId(cur.id)){parts.unshift('#'+esc(cur.id));var a=parts.join(' > ');if(uniq(a,scope))return a;parts.shift()}
      var p=cur.parentElement;
      if(p){var same=0,idx=0;for(var c=p.firstElementChild;c;c=c.nextElementSibling){if(c.localName===t){same++;if(c===cur)idx=same}}
        if(same>1)part+=':nth-of-type('+idx+')'}
      parts.unshift(part);var sel=parts.join(' > ');if(uniq(sel,scope))return sel;
      cur=p;
    }
    return parts.join(' > ');
  }
  function css(){return cssIn(el,scopeOf(el))}
  function xpath(){
    var parts=[],cur=el;
    while(cur&&cur.nodeType===1){
      var t=cur.localName,i=1;
      for(var s=cur.previousElementSibling;s;s=s.previousElementSibling){if(s.localName===t)i++}
      parts.unshift(t+'['+i+']');cur=cur.parentElement;
    }
    return '/'+parts.join('/');
  }
  function rootPath(){
    var steps=[],node=el;
    for(var guard=0;node&&guard<16;guard++){
      var root=node.getRootNode?node.getRootNode():null;
      if(root&&root.host){
        var host=root.host;
        steps.unshift({kind:'shadow',css:cssIn(host,scopeOf(host))});
        node=host;
        continue;
      }
      var win=null;
      try{win=(node.ownerDocument||document).defaultView}catch(e){}
      var frame=null;
      try{frame=win&&win.frameElement}catch(e){}
      if(frame&&frame.nodeType===1){
        steps.unshift({kind:'frame',css:cssIn(frame,scopeOf(frame))});
        node=frame;
        continue;
      }
      try{if(win&&win.top&&win.top!==win)steps.unshift({kind:'frame',css:''});}catch(e){steps.unshift({kind:'frame',css:''});}
      break;
    }
    return steps;
  }
  var text=(el.innerText||el.textContent||'');
  if(el.localName==='input'||el.localName==='textarea'||el.localName==='select')text='';
  text=text.replace(/\\s+/g,' ').trim().slice(0,maxText);
  var ac=((el.getAttribute&&el.getAttribute('autocomplete'))||'').toLowerCase();
  var sensitive=(el.localName==='input'&&(el.type||'').toLowerCase()==='password')||
    /(current-password|new-password|one-time-code|cc-number|cc-csc|cc-exp)/.test(ac);
  var r=el.getBoundingClientRect?el.getBoundingClientRect():{left:0,top:0,width:0,height:0};
  var sel=css(),row,path=rootPath(),shadow=false;
  for(var i=0;i<path.length;i++)if(path[i].kind==='shadow')shadow=true;
  try{var seen=new Map(),block=rowOf(el,seen);
    if(block&&rowPinned(sel,block,doc)!=='id')row=rowSays(block,seen)||undefined}catch(e){}
  return {css:sel,xpath:shadow?'':xpath(),row:row,text:text,tag:el.localName,sensitive:sensitive,rootPath:path,
    bbox:{x:Math.round(r.left),y:Math.round(r.top),width:Math.round(r.width),height:Math.round(r.height)}};
}`

/**
 * Key of the bundle of the element that got typed text or a key, among the
 * bundles by ref. It says whether that was a password; replay does not use it.
 */
export const FOCUSED_LOCATOR = 'focused'

/** Live accessibility role and name of one element. */
export async function axIdentity(
  session: ProtocolApi,
  backendNodeId: number,
): Promise<{ role: string; name: string } | undefined> {
  const tree = await session.Accessibility.getPartialAXTree({
    backendNodeId,
    fetchRelatives: false,
  })
  const nodes = (tree.nodes ?? []) as AXNode[]
  const node =
    nodes.find((entry) => entry.backendDOMNodeId === backendNodeId) ?? nodes[0]
  // A hidden or presentational node has no identity to match against.
  if (!node || node.ignored) return undefined
  const role = typeof node.role?.value === 'string' ? node.role.value : ''
  const name = typeof node.name?.value === 'string' ? node.name.value : ''
  return { role, name }
}

/**
 * Runs on the element: its visible text as LOCATOR_FN records it, or null for
 * a field, whose text is a value.
 */
const LIVE_TEXT_FN = `function(maxText){
  var el=this;
  if(el.isContentEditable||['input','textarea','select'].indexOf(el.localName)>=0)return null;
  return (el.innerText||el.textContent||'').replace(/\\s+/g,' ').trim().slice(0,maxText);
}`

/** Live role, name and visible text of one element, for matchesIdentity. */
export async function liveIdentity(
  session: ProtocolApi,
  backendNodeId: number,
): Promise<LiveIdentity | undefined> {
  const identity = await axIdentity(session, backendNodeId)
  if (!identity) return undefined
  const resolved = await session.DOM.resolveNode({ backendNodeId })
  const objectId = resolved.object?.objectId
  if (!objectId) return undefined
  try {
    const result = await session.Runtime.callFunctionOn({
      functionDeclaration: LIVE_TEXT_FN,
      objectId,
      returnByValue: true,
      arguments: [{ value: MAX_TEXT_CHARS }],
    })
    if (result.exceptionDetails) return undefined
    const text = result.result?.value
    return typeof text === 'string' ? { ...identity, text } : identity
  } finally {
    await session.Runtime.releaseObject({ objectId }).catch(() => {})
  }
}

/**
 * Records a bundle for the element at `backendNodeId` in `session`'s
 * document. `identity` is the role/name the caller already knows (a snapshot
 * ref); without it the accessibility tree is asked.
 */
export async function captureLocator(
  session: ProtocolApi,
  backendNodeId: number,
  pageUrl: string | undefined,
  identity?: { role: string; name: string },
): Promise<LocatorBundle> {
  const resolved = await session.DOM.resolveNode({ backendNodeId })
  const objectId = resolved.object?.objectId
  if (!objectId) throw new Error('Element is no longer in the page.')
  let raw: Partial<LocatorBundle> = {}
  try {
    const result = await session.Runtime.callFunctionOn({
      functionDeclaration: LOCATOR_FN,
      objectId,
      returnByValue: true,
      arguments: [{ value: MAX_TEXT_CHARS }],
    })
    raw = (result.result?.value ?? {}) as Partial<LocatorBundle>
  } finally {
    await session.Runtime.releaseObject({ objectId }).catch(() => {})
  }
  const who = identity ??
    (await axIdentity(session, backendNodeId).catch(() => undefined)) ?? {
      role: '',
      name: '',
    }
  return {
    role: who.role,
    name: who.name.slice(0, MAX_NAME_CHARS),
    ...(raw.css && { css: raw.css.slice(0, MAX_SELECTOR_CHARS) }),
    ...(raw.xpath && { xpath: raw.xpath.slice(0, MAX_SELECTOR_CHARS) }),
    ...(Array.isArray(raw.rootPath) && raw.rootPath.length
      ? {
          rootPath: raw.rootPath
            .filter(
              (step) =>
                step &&
                (step.kind === 'shadow' || step.kind === 'frame') &&
                typeof step.css === 'string',
            )
            .slice(0, 16)
            .map((step) => ({
              kind: step.kind,
              css: step.css.slice(0, MAX_SELECTOR_CHARS),
            })),
        }
      : {}),
    ...(raw.text && { text: raw.text }),
    ...(raw.tag && { tag: raw.tag }),
    ...(raw.row && { row: raw.row }),
    ...(raw.bbox && { bbox: raw.bbox }),
    urlPattern: urlPatternOf(pageUrl),
    ...(raw.sensitive && { sensitive: true }),
  }
}

import type { ProtocolApi } from '@roo/cdp-protocol/protocol-api'
import { documentPoint, isPointOnScreen } from './geometry'

/**
 * Hit-testing before a click: is the element we mean to click the one under
 * the pointer? Cookie banners, sticky headers and modal backdrops often sit
 * over the target, and a trusted click at its centre would silently land on
 * them instead. When that happens the click is refused with the covering
 * element named, e.g. "covered by <div#consent-banner>", so the agent knows
 * what to dismiss.
 */

/** Roo's agent glow (apps/app glow.content); its only clickable part is the Stop button. */
export const ROO_GLOW_OVERLAY_ID = 'roo-glow-overlay'

/**
 * Runs with `this` = target and `hit` = topmost node at the click point.
 * Returns null when the click would reach the target (the hit is the target,
 * inside it, an ancestor of it or one of its labels), otherwise a short
 * description of the outermost element covering it. With `ancestorReaches` an
 * ancestor of the target does not cover it.
 *
 * Parents are those the page is drawn with: an element placed in a slot sits
 * inside the web component's own button or link. A closed shadow root hides
 * that slot (assignedSlot is null), so the slots of the roots around the
 * target and the hit are asked instead.
 */
const COVER_FN = `function (hit, ancestorReaches) {
  const roots = new Set();
  for (const start of [this, hit]) for (let r = start && start.getRootNode(); r && r.host; r = r.host.getRootNode()) roots.add(r);
  const slotOf = (n) => {
    if (n.assignedSlot) return n.assignedSlot;
    for (const r of roots) if (r.host === n.parentNode) for (const s of r.querySelectorAll('slot')) if (s.assignedNodes().includes(n)) return s;
    return null;
  };
  const parent = (n) => slotOf(n) || n.parentNode || n.host || null;
  const contains = (a, b) => { for (let n = b; n; n = parent(n)) if (n === a) return true; return false; };
  const describe = (el) => {
    let out = el.localName;
    if (el.id) out += '#' + el.id;
    const classes = typeof el.className === 'string' ? el.className.trim().split(/\\s+/).filter(Boolean).slice(0, 2) : [];
    for (const c of classes) out += '.' + c;
    const role = el.getAttribute('role');
    if (role) out += '[role=' + role + ']';
    const label = (el.getAttribute('aria-label') || el.innerText || '').trim().replace(/\\s+/g, ' ').slice(0, 40);
    return '<' + out + '>' + (label ? ' "' + label + '"' : '');
  };
  if (hit && hit.nodeType !== 1) hit = hit.parentElement || parent(hit);
  if (!hit || hit.nodeType !== 1) return null;
  if (hit.ownerDocument && this.ownerDocument && hit.ownerDocument !== this.ownerDocument) {
    // The hit is in another document (a frame's parent). A frame that holds
    // this document lets the click through; anything else there covers it.
    var frame = this.ownerDocument.defaultView && this.ownerDocument.defaultView.frameElement;
    for (var f = frame; f; f = f.ownerDocument && f.ownerDocument.defaultView && f.ownerDocument.defaultView.frameElement) {
      if (f === hit) return null;
    }
    return describe(hit) + ' (outside the target frame)';
  }
  if (contains(this, hit)) return null;
  const isShadowHost = (n) => {
    for (let r = this.getRootNode(); r && r.host; r = r.host.getRootNode()) if (r.host === n) return true;
    return false;
  };
  if (isShadowHost(hit)) return null;
  if (this.labels && Array.from(this.labels).some((label) => contains(label, hit))) return null;
  const isField = (el) => {
    const tag = el.localName;
    const type = String(el.type || '').toLowerCase();
    const role = String((el.getAttribute && el.getAttribute('role')) || '').toLowerCase();
    if (el.isContentEditable || tag === 'textarea') return true;
    if (tag === 'input' && !/^(button|submit|reset|checkbox|radio|file|image|hidden|range|color)$/.test(type)) return true;
    if (role === 'textbox' || role === 'searchbox') return true;
    const cls = typeof el.className === 'string' ? el.className : '';
    return /(^|\\s)(inputarea|native-edit-context|ace_text-input)(\\s|$)/.test(cls);
  };
  const interactive = (el) => {
    for (let n = el; n && n.nodeType === 1; n = parent(n)) {
      const tag = n.localName;
      const role = String((n.getAttribute && n.getAttribute('role')) || '').toLowerCase();
      if (/^(button|a|select|option|textarea|input|summary|label)$/.test(tag)) return true;
      if (/^(button|link|menuitem|option|checkbox|radio|switch|tab)$/.test(role)) return true;
    }
    return false;
  };
  // An editor keeps a hidden input beside its drawn text (Monaco, CodeMirror,
  // Ace): clicking those lines focuses the input, so they do not cover it.
  const widget = isField(this) && this.closest ? this.closest('.monaco-editor,.cm-editor,.CodeMirror,.ace_editor') : null;
  if (widget && contains(widget, hit) && !interactive(hit)) return null;
  if (contains(hit, this)) {
    if (ancestorReaches) return null;
    return describe(hit) + ' is an ancestor of the target, so the click cannot reach the element';
  }
  const doc = this.ownerDocument;
  let top = hit;
  for (let n = parent(hit); n && n.nodeType === 1 && n !== doc.body && n !== doc.documentElement && !contains(n, this); n = parent(n)) top = n;
  if (top.id === '${ROO_GLOW_OVERLAY_ID}') return "Roo's own Stop button (never click it; scroll the target away from the bottom of the window instead)";
  return top === hit ? describe(hit) : describe(top) + ' (topmost: ' + describe(hit) + ')';
}`

/** The node a click at `point` lands on; undefined when it cannot be told. */
export async function nodeAt(
  session: ProtocolApi,
  point: { x: number; y: number },
): Promise<number | undefined> {
  try {
    const hit = await session.DOM.getNodeForLocation({
      ...(await documentPoint(session, point)),
      includeUserAgentShadowDOM: false,
      // Hit-test the way a real click lands: an element with
      // pointer-events: none lets the click through, so it never covers
      // anything. With this true, Roo's own full-page glow (pointer-events:
      // none) was reported as covering every target and every click was
      // refused.
      ignorePointerEventsNone: false,
    })
    return hit.backendNodeId || undefined
  } catch {
    return undefined
  }
}

/**
 * Names the element covering `backendNodeId` at `point`, or null. Best effort.
 * A hover also counts when it lands on an ancestor of the target: a tooltip
 * around a disabled button (pointer-events: none) listens there.
 */
export async function findCoveringElement(
  session: ProtocolApi,
  backendNodeId: number,
  point: { x: number; y: number },
  action: 'click' | 'hover' = 'click',
): Promise<string | null> {
  if (typeof session.DOM.getNodeForLocation !== 'function') return null
  try {
    if (!(await isPointOnScreen(session, point))) {
      return 'the edge of the visible page (the click point is off-screen, so the click cannot reach the element; scroll it into view)'
    }
    const hitResult = await session.DOM.getNodeForLocation({
      ...(await documentPoint(session, point)),
      includeUserAgentShadowDOM: false,
      ignorePointerEventsNone: false,
    })
    const hit = hitResult.backendNodeId || undefined
    if (!hit) {
      return 'nothing on the page at that point (the click cannot reach the element)'
    }
    if (hit === backendNodeId) return null
    const [target, covering] = await Promise.all([
      session.DOM.resolveNode({ backendNodeId }),
      session.DOM.resolveNode({ backendNodeId: hit }),
    ])
    const targetId = target.object?.objectId
    const coveringId = covering.object?.objectId
    if (!targetId || !coveringId) return null
    try {
      const result = await session.Runtime.callFunctionOn({
        objectId: targetId,
        functionDeclaration: COVER_FN,
        arguments: [{ objectId: coveringId }, { value: action === 'hover' }],
        returnByValue: true,
      })
      const value = result.result?.value
      return typeof value === 'string' ? value : null
    } catch {
      // The hit and target are in different documents (a same-origin frame).
      // Compare from the hit's side: an iframe that holds the target lets the
      // click through; any other node, including another frame, covers it.
      return await describeOutsideHit(session, targetId, coveringId)
    }
  } catch {
    // No hit-test (detached node, odd frame): click as before.
    return null
  }
}

/** Describes a covering node reached in another document; null for a frame holding the target. */
async function describeOutsideHit(
  session: ProtocolApi,
  targetId: string,
  objectId: string,
): Promise<string | null> {
  try {
    const result = await session.Runtime.callFunctionOn({
      objectId,
      functionDeclaration: `function(){
        if (!this || this.nodeType !== 1) return '';
        var out = this.localName;
        if (this.id) out += '#' + this.id;
        var classes = typeof this.className === 'string' ? this.className.trim().split(/\\s+/).filter(Boolean).slice(0, 2) : [];
        for (var i = 0; i < classes.length; i++) out += '.' + classes[i];
        var role = this.getAttribute('role');
        if (role) out += '[role=' + role + ']';
        var label = (this.getAttribute('aria-label') || this.innerText || '').trim().replace(/\\s+/g, ' ').slice(0, 40);
        var parts = [], n = this;
        while (n && n.nodeType === 1) {
          var p = n.parentElement, i = 0;
          if (p) for (var k = 0; k < p.children.length; k++) if (p.children[k] === n) { i = k; break; }
          parts.unshift(i);
          n = p;
        }
        return {
          frame: this.localName === 'iframe' || this.localName === 'frame',
          description: '<' + out + '>' + (label ? ' "' + label + '"' : ''),
          path: parts.join('/')
        };
      }`,
      returnByValue: true,
    })
    const value = result.result?.value
    if (typeof value === 'string') return value || null
    if (!value || typeof value !== 'object') return null
    const info = value as {
      frame?: unknown
      description?: unknown
      path?: unknown
    }
    const description =
      typeof info.description === 'string' ? info.description : ''
    if (info.frame !== true) return description || null
    const matches = await session.Runtime.callFunctionOn({
      objectId: targetId,
      functionDeclaration: `function (path) {
        var nodePath = function (el) {
          var parts = [], n = el;
          while (n && n.nodeType === 1) {
            var p = n.parentElement, i = 0;
            if (p) for (var k = 0; k < p.children.length; k++) if (p.children[k] === n) { i = k; break; }
            parts.unshift(i);
            n = p;
          }
          return parts.join('/');
        };
        var f = this.ownerDocument && this.ownerDocument.defaultView && this.ownerDocument.defaultView.frameElement;
        for (var d = 0; f && d < 10; d++) {
          if (nodePath(f) === path) return true;
          f = f.ownerDocument && f.ownerDocument.defaultView && f.ownerDocument.defaultView.frameElement;
        }
        return false;
      }`,
      arguments: [{ value: typeof info.path === 'string' ? info.path : '' }],
      returnByValue: true,
    }).catch(() => undefined)
    if (matches?.result?.value === true) return null
    return description ? `${description} (outside the target frame)` : null
  } catch {
    return null
  }
}

export class ElementCoveredError extends Error {
  constructor(
    readonly cover: string,
    readonly point: { x: number; y: number },
    action: 'click' | 'hover' = 'click',
  ) {
    const verb = action === 'hover' ? 'hover' : 'click'
    const past = action === 'hover' ? 'hovered' : 'clicked'
    const Action = action === 'hover' ? 'Hover' : 'Click'
    super(
      `${Action} target is covered by ${cover} at (${Math.round(point.x)}, ${Math.round(point.y)}); a ${verb} there would hit it instead, so nothing was ${past}. Dismiss it first (consent_dismiss for cookie banners, close the dialog or overlay), scroll the target clear of sticky bars, or click the covering element itself if that is what you meant.`,
    )
    this.name = 'ElementCoveredError'
  }
}

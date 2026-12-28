import type { ProtocolApi } from '@roo/cdp-protocol/protocol-api'
import { actingOnPage } from '../actor'
import { ensureInputFocus } from './focus'

function quadCenter(q: number[]): { x: number; y: number } {
  const x = ((q[0] ?? 0) + (q[2] ?? 0) + (q[4] ?? 0) + (q[6] ?? 0)) / 4
  const y = ((q[1] ?? 0) + (q[3] ?? 0) + (q[5] ?? 0) + (q[7] ?? 0)) / 4
  return { x, y }
}

/**
 * Click point for an element, in the coordinate basis of `session`. Three-tier fallback:
 * getContentQuads → getBoxModel → getBoundingClientRect. The caller dispatches input on the
 * same session, so OOPIF coordinates resolve correctly without a manual transform.
 */
export async function getElementCenter(
  session: ProtocolApi,
  backendNodeId: number,
): Promise<{ x: number; y: number }> {
  try {
    const quads = await session.DOM.getContentQuads({ backendNodeId })
    const q = quads.quads?.[0] as unknown as number[] | undefined
    if (q && q.length >= 8) return quadCenter(q)
  } catch {
    // fall through
  }

  try {
    const box = await session.DOM.getBoxModel({ backendNodeId })
    const content = box.model?.content as unknown as number[] | undefined
    if (content && content.length >= 8) return quadCenter(content)
  } catch {
    // fall through
  }

  const objectId = await resolveObjectId(session, backendNodeId)
  const bounds = await session.Runtime.callFunctionOn({
    functionDeclaration:
      'function(){var r=this.getBoundingClientRect();return{x:r.left,y:r.top,w:r.width,h:r.height}}',
    objectId,
    returnByValue: true,
  })
  const rect = bounds.result?.value as
    | { x: number; y: number; w: number; h: number }
    | undefined
  if (!rect || rect.w <= 0 || rect.h <= 0) {
    throw new Error('Could not get element bounds.')
  }
  return { x: rect.x + rect.w / 2, y: rect.y + rect.h / 2 }
}

interface Box {
  left: number
  top: number
  right: number
  bottom: number
}

/** The session's viewport, or null when it cannot be read. */
async function viewportOf(session: ProtocolApi): Promise<Box | null> {
  try {
    const { cssLayoutViewport: v } = await session.Page.getLayoutMetrics()
    if (
      typeof v?.clientWidth !== 'number' ||
      typeof v?.clientHeight !== 'number'
    ) {
      return null
    }
    return { left: 0, top: 0, right: v.clientWidth, bottom: v.clientHeight }
  } catch {
    return null
  }
}

/**
 * `point` (viewport CSS pixels, as input takes it) in the coordinates
 * DOM.getNodeForLocation takes: from the top of the document, so a scrolled
 * page adds its scroll offset.
 */
export async function documentPoint(
  session: ProtocolApi,
  point: { x: number; y: number },
): Promise<{ x: number; y: number }> {
  try {
    const { cssLayoutViewport: v } = await session.Page.getLayoutMetrics()
    return {
      x: Math.round(point.x + (v?.pageX ?? 0)),
      y: Math.round(point.y + (v?.pageY ?? 0)),
    }
  } catch {
    return { x: Math.round(point.x), y: Math.round(point.y) }
  }
}

/** Whether input at `point` reaches the page. True when the viewport is unknown. */
export async function isPointOnScreen(
  session: ProtocolApi,
  point: { x: number; y: number },
): Promise<boolean> {
  const view = await viewportOf(session)
  return (
    !view ||
    (point.x >= view.left &&
      point.x < view.right &&
      point.y >= view.top &&
      point.y < view.bottom)
  )
}

/**
 * The element's box in its own frame and the part of it left there by the
 * frame's window and the scroll containers around it; null when none is.
 */
const CLIPPED_BOX_FN = `function(){
  var r=this.getBoundingClientRect(), w=this.ownerDocument.defaultView;
  var left=Math.max(r.left,0), top=Math.max(r.top,0);
  var right=Math.min(r.right,w.innerWidth), bottom=Math.min(r.bottom,w.innerHeight);
  for(var p=this.parentElement;p&&p!==this.ownerDocument.documentElement;p=p.parentElement){
    var cs=getComputedStyle(p);
    var ox=cs.overflowX, oy=cs.overflowY;
    if(ox==='visible'&&oy==='visible')continue;
    var pr=p.getBoundingClientRect();
    if(ox!=='visible'){left=Math.max(left,pr.left);right=Math.min(right,pr.right);}
    if(oy!=='visible'){top=Math.max(top,pr.top);bottom=Math.min(bottom,pr.bottom);}
  }
  if(right-left<1||bottom-top<1)return null;
  return {
    box:{left:r.left,top:r.top,right:r.right,bottom:r.bottom},
    part:{left:left,top:top,right:right,bottom:bottom}
  };
}`

/** The box around all of the element's quads, in the session's coordinates. */
async function sessionBox(
  session: ProtocolApi,
  backendNodeId: number,
): Promise<Box | null> {
  const { quads } = await session.DOM.getContentQuads({ backendNodeId })
  const points = ((quads ?? []) as unknown as number[][]).flat()
  if (points.length < 8) return null
  const xs = points.filter((_, index) => index % 2 === 0)
  const ys = points.filter((_, index) => index % 2 === 1)
  return {
    left: Math.min(...xs),
    top: Math.min(...ys),
    right: Math.max(...xs),
    bottom: Math.max(...ys),
  }
}

/** Moves `value` from the range `from`..`to` to the range `onto`..`end`. */
function project(
  value: number,
  from: number,
  to: number,
  onto: number,
  end: number,
): number {
  return to === from
    ? onto
    : onto + ((value - from) / (to - from)) * (end - onto)
}

/** Centre of the part of the element inside the viewport, or null when none is. */
async function visibleCenter(
  session: ProtocolApi,
  backendNodeId: number,
): Promise<{ x: number; y: number } | null> {
  const clipped = (await callOnElement(
    session,
    backendNodeId,
    CLIPPED_BOX_FN,
  ).catch(() => undefined)) as { box?: Box; part?: Box } | null | undefined
  if (clipped === null) return null
  const whole = await sessionBox(session, backendNodeId)
  if (!whole) return null
  let { left, top, right, bottom } = whole
  if (clipped?.box && clipped.part) {
    // The page measures from the element's own frame, input from the session's
    // top frame. The quads give the same box in the latter, wherever the
    // frames in between are placed and however they are scaled.
    const { box, part } = clipped
    const x = (v: number) =>
      project(v, box.left, box.right, whole.left, whole.right)
    const y = (v: number) =>
      project(v, box.top, box.bottom, whole.top, whole.bottom)
    left = x(part.left)
    right = x(part.right)
    top = y(part.top)
    bottom = y(part.bottom)
  }
  const view = await viewportOf(session)
  if (view) {
    left = Math.max(view.left, left)
    right = Math.min(view.right, right)
    top = Math.max(view.top, top)
    bottom = Math.min(view.bottom, bottom)
  } else if (!clipped) {
    return null
  }
  if (right - left < 1 || bottom - top < 1) return null
  return { x: (left + right) / 2, y: (top + bottom) / 2 }
}

/**
 * A point of the element that is on screen, scrolling it into view only when
 * no part of it is. A wheel event at the centre of a list taller than the
 * window, or further down the page, is outside the viewport and scrolls nothing.
 */
export async function pointOnScreen(
  session: ProtocolApi,
  backendNodeId: number,
): Promise<{ x: number; y: number }> {
  const visible = () => visibleCenter(session, backendNodeId).catch(() => null)
  const now = await visible()
  if (now) return now
  await scrollIntoView(session, backendNodeId)
  return (await visible()) ?? getElementCenter(session, backendNodeId)
}

/**
 * Where to click an element: its centre, or the centre of the part on screen
 * when it is so large (a long document in an editor) that its own centre is
 * outside the window, where a click reaches nothing.
 */
export async function getClickPoint(
  session: ProtocolApi,
  backendNodeId: number,
): Promise<{ x: number; y: number }> {
  const center = await getElementCenter(session, backendNodeId)
  if (await isPointOnScreen(session, center)) return center
  const visible = await visibleCenter(session, backendNodeId).catch(() => null)
  return visible ?? center
}

export async function scrollIntoView(
  session: ProtocolApi,
  backendNodeId: number,
): Promise<void> {
  try {
    await session.DOM.scrollIntoViewIfNeeded({ backendNodeId })
  } catch {
    // best-effort
  }
}

export async function focusElement(
  session: ProtocolApi,
  backendNodeId: number,
): Promise<void> {
  // A page without focus sends its focus events only when the first key comes,
  // so a dialog that keeps the keyboard to itself would take it back too late.
  await ensureInputFocus(session)
  // DOM.focus takes the backend id directly. Pushing it to a frontend node id
  // first needs DOM.getDocument on this session, which nothing guarantees:
  // without it every focus failed with "Document needs to be requested first".
  await session.DOM.focus({ backendNodeId })
}

export async function jsClick(
  session: ProtocolApi,
  backendNodeId: number,
): Promise<void> {
  const objectId = await resolveObjectId(session, backendNodeId)
  await actingOnPage(() =>
    session.Runtime.callFunctionOn({
      functionDeclaration: 'function(){this.click()}',
      objectId,
    }),
  )
}

export async function resolveObjectId(
  session: ProtocolApi,
  backendNodeId: number,
): Promise<string> {
  const resolved = await session.DOM.resolveNode({ backendNodeId })
  const objectId = resolved.object?.objectId
  if (!objectId)
    throw new Error('Element not found in DOM. Take a new snapshot.')
  return objectId
}

export async function getInputValue(
  session: ProtocolApi,
  backendNodeId: number,
): Promise<string> {
  try {
    const value = await callOnElement(
      session,
      backendNodeId,
      'function(){return this.value??this.textContent??""}',
    )
    return (value as string) ?? ''
  } catch {
    return ''
  }
}

export async function callOnElement(
  session: ProtocolApi,
  backendNodeId: number,
  fn: string,
  args?: unknown[],
): Promise<unknown> {
  const objectId = await resolveObjectId(session, backendNodeId)
  const result = await session.Runtime.callFunctionOn({
    functionDeclaration: fn,
    objectId,
    returnByValue: true,
    ...(args && { arguments: args.map((value) => ({ value })) }),
  })
  return result.result?.value
}

/** Like callOnElement for an object that stays in the page; its handle, if any. */
export async function handleFrom(
  session: ProtocolApi,
  backendNodeId: number,
  fn: string,
): Promise<string | undefined> {
  const objectId = await resolveObjectId(session, backendNodeId)
  const result = await session.Runtime.callFunctionOn({
    functionDeclaration: fn,
    objectId,
  })
  return result.result?.objectId
}

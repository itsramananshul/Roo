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

/** Centre of the element's clipped visible box, including scroll containers. */
const CLIPPED_CENTER_FN = `function(){
  var r=this.getBoundingClientRect();
  var left=Math.max(r.left,0), top=Math.max(r.top,0);
  var right=Math.min(r.right,window.innerWidth), bottom=Math.min(r.bottom,window.innerHeight);
  for(var p=this.parentElement;p&&p!==document.documentElement;p=p.parentElement){
    var cs=getComputedStyle(p);
    var ox=cs.overflowX, oy=cs.overflowY;
    if(ox==='visible'&&oy==='visible')continue;
    var pr=p.getBoundingClientRect();
    if(ox!=='visible'){left=Math.max(left,pr.left);right=Math.min(right,pr.right);}
    if(oy!=='visible'){top=Math.max(top,pr.top);bottom=Math.min(bottom,pr.bottom);}
  }
  if(right-left<1||bottom-top<1)return null;
  var x=(left+right)/2, y=(top+bottom)/2;
  var w=this.ownerDocument&&this.ownerDocument.defaultView;
  while(w&&w!==window){
    var f=w.frameElement;if(!f)return null;
    var o=f.getBoundingClientRect(), fs=getComputedStyle(f);
    var sx=f.offsetWidth?o.width/f.offsetWidth:1,sy=f.offsetHeight?o.height/f.offsetHeight:1;
    x=o.left+(f.clientLeft+(parseFloat(fs.paddingLeft)||0)+x)*sx;
    y=o.top+(f.clientTop+(parseFloat(fs.paddingTop)||0)+y)*sy;
    w=f.ownerDocument&&f.ownerDocument.defaultView;
  }
  return {x:x,y:y};
}`

/** Centre of the part of the element inside the viewport, or null when none is. */
async function visibleCenter(
  session: ProtocolApi,
  backendNodeId: number,
): Promise<{ x: number; y: number } | null> {
  const clipped = await callOnElement(
    session,
    backendNodeId,
    CLIPPED_CENTER_FN,
  ).catch(() => undefined)
  if (clipped === null) return null
  if (
    clipped &&
    typeof clipped === 'object' &&
    typeof (clipped as { x?: unknown }).x === 'number' &&
    typeof (clipped as { y?: unknown }).y === 'number'
  ) {
    return clipped as { x: number; y: number }
  }
  const view = await viewportOf(session)
  if (!view) return null
  const { quads } = await session.DOM.getContentQuads({ backendNodeId })
  const q = quads?.[0] as unknown as number[] | undefined
  if (!q || q.length < 8) return null
  const xs = [q[0], q[2], q[4], q[6]] as number[]
  const ys = [q[1], q[3], q[5], q[7]] as number[]
  const left = Math.max(view.left, Math.min(...xs))
  const right = Math.min(view.right, Math.max(...xs))
  const top = Math.max(view.top, Math.min(...ys))
  const bottom = Math.min(view.bottom, Math.max(...ys))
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

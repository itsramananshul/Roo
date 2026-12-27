import { chromeClip } from '@roo/browser-core/core/page-clip'
import {
  captureInTime,
  runExclusiveScreenshotCapture,
} from '@roo/browser-core/core/screenshot-queue'
import type { BrowserSession } from '@roo/browser-core/core/session'
import type { ProtocolApi } from '@roo/cdp-protocol/protocol-api'
import { axIdentity } from '../action-cache/locator'
import { OVERLAY_FN, PAGE_RECT_FN } from './highlight'
import { buildRegionClip } from './screenshot'

/**
 * "The user points, the agent sees": the page enters the browser's own
 * element picker (Overlay.setInspectMode, the DevTools "select an element"
 * mode) with a banner saying what to click. Hovering outlines elements; the
 * click is swallowed by the picker, so nothing on the page is activated.
 *
 *   setInspectMode(searchForNode) + banner (isolated world)
 *     -> Overlay.inspectNodeRequested {backendNodeId}   picked
 *     -> Esc (binding from the banner's world)         cancelled
 *     -> Overlay.inspectModeCanceled                   cancelled
 *   then: inspect mode off, banner removed, the pick flashed with the
 *   `highlight` overlay, and its ref, role/name and a screenshot crop returned.
 *
 * The agent uses it through the `point` tool; the side panel's "Point at it"
 * uses pickElement directly through the server's /point route.
 */

const WORLD = 'roo-point'
const BANNER_ATTR = 'data-roo-point'
export const MAX_PROMPT_CHARS = 200
/** Padding around the crop, so the user's element is seen in context. */
const CROP_PADDING = 12
const MAX_ANCESTORS = 10
const FLASH_MS = 2_500

export interface PickedElement {
  status: 'picked'
  url: string
  /** Ref of the element (or its nearest ancestor with one) in a fresh snapshot. */
  ref?: string
  role: string
  name: string
  tag?: string
  text?: string
  bbox?: { x: number; y: number; width: number; height: number }
  crop?: { data: string; mimeType: 'image/png' }
}

export type PickOutcome =
  | PickedElement
  | { status: 'cancelled'; reason: string }

/** Draws the "click the element you mean" banner; Esc calls the cancel binding. */
const BANNER_FN = `function(text,attr,binding){
  document.querySelectorAll('['+attr+']').forEach(function(e){e.remove()});
  var host=document.createElement('roo-point');host.setAttribute(attr,'');
  host.style.cssText='all:initial;position:fixed;left:50%;top:12px;transform:translateX(-50%);z-index:2147483647;pointer-events:none;';
  var root=host.attachShadow({mode:'closed'});
  var b=document.createElement('div');
  b.style.cssText='font:600 13px/18px system-ui,-apple-system,sans-serif;color:#fff;background:#f97316;padding:8px 14px;border-radius:10px;box-shadow:0 6px 24px rgba(0,0,0,.25);max-width:70vw;';
  b.textContent=text;root.appendChild(b);
  (document.body||document.documentElement).appendChild(host);
  function onKey(e){if(e.key==='Escape'){removeEventListener('keydown',onKey,true);host.remove();try{window[binding]('cancel')}catch(x){}}}
  addEventListener('keydown',onKey,true);
  return true;
}`

/** Ancestors of `this`, nearest first (the element itself included). */
const ANCESTORS_FN = `function(max){var out=[],el=this;while(el&&el.nodeType===1&&out.length<max){out.push(el);el=el.parentElement||(el.getRootNode&&el.getRootNode().host)||null}return out}`

const DESCRIBE_FN = `function(){var pageRect=${PAGE_RECT_FN};
  var r=pageRect(this)||this.getBoundingClientRect();
  return {tag:this.localName,text:String(this.innerText||this.textContent||'').replace(/\\s+/g,' ').trim().slice(0,200),
    x:r.left,y:r.top,width:r.width,height:r.height}}`

async function mainFrameId(session: ProtocolApi): Promise<string> {
  const tree = await session.Page.getFrameTree()
  return (tree.frameTree as { frame: { id: string } }).frame.id
}

async function ancestorIds(
  session: ProtocolApi,
  backendNodeId: number,
): Promise<number[]> {
  const resolved = await session.DOM.resolveNode({ backendNodeId })
  const objectId = resolved.object?.objectId
  if (!objectId) return [backendNodeId]
  const group = 'roo-point'
  try {
    const list = await session.Runtime.callFunctionOn({
      functionDeclaration: ANCESTORS_FN,
      objectId,
      arguments: [{ value: MAX_ANCESTORS }],
      objectGroup: group,
    })
    const arrayId = list.result?.objectId
    if (!arrayId) return [backendNodeId]
    const props = await session.Runtime.getProperties({
      objectId: arrayId,
      ownProperties: true,
    })
    const ids: number[] = []
    for (const prop of props.result ?? []) {
      if (!/^\d+$/.test(prop.name) || !prop.value?.objectId) continue
      const described = await session.DOM.describeNode({
        objectId: prop.value.objectId,
      })
      if (typeof described.node?.backendNodeId === 'number') {
        ids.push(described.node.backendNodeId)
      }
    }
    return ids.length ? ids : [backendNodeId]
  } finally {
    await session.Runtime.releaseObjectGroup({ objectGroup: group }).catch(
      () => {},
    )
    await session.Runtime.releaseObject({ objectId }).catch(() => {})
  }
}

/** Outlines the pick briefly with the same overlay `highlight` draws. */
async function flash(
  session: ProtocolApi,
  backendNodeId: number,
  label: string,
): Promise<void> {
  const world = await session.Page.createIsolatedWorld({
    frameId: await mainFrameId(session),
    worldName: 'roo-highlight',
  })
  const resolved = await session.DOM.resolveNode({
    backendNodeId,
    executionContextId: world.executionContextId,
  })
  const objectId = resolved.object?.objectId
  if (!objectId) return
  await session.Runtime.callFunctionOn({
    functionDeclaration: OVERLAY_FN,
    executionContextId: world.executionContextId,
    arguments: [
      { value: [{ arg: 0, label }] },
      { value: '#f97316' },
      { value: FLASH_MS },
      { value: 'data-roo-highlight' },
      { objectId },
    ],
    returnByValue: true,
  })
}

interface RefMatch {
  ref?: string
  role?: string
  name?: string
  /** The element the ref names, else the picked node itself. */
  target: number
}

/**
 * Mints refs for the current page and finds the pick, or its nearest
 * ancestor with a ref: a click often lands on a span or text inside the
 * button, and the button is what the agent can act on.
 */
async function nearestRef(
  browser: BrowserSession,
  pageId: number,
  session: ProtocolApi,
  picked: number,
  pickedSessionId?: string,
  mainSessionId?: string,
): Promise<RefMatch> {
  const observer = browser.observe(pageId)
  await observer.snapshot()
  const chain = await ancestorIds(session, picked).catch(() => [picked])
  const inFrame =
    pickedSessionId !== undefined && pickedSessionId !== mainSessionId
  for (const id of chain) {
    for (const [ref, entry] of observer.lastRefs.byRef) {
      if (entry.backendNodeId !== id) continue
      if (
        inFrame
          ? entry.frameSession === pickedSessionId
          : entry.frameSession === undefined
      ) {
        return { ref, role: entry.role, name: entry.name, target: id }
      }
    }
  }
  return { target: picked }
}

async function describePick(
  browser: BrowserSession,
  pageId: number,
  session: ProtocolApi,
  pickSession: ProtocolApi,
  picked: number,
  pickedSessionId?: string,
  mainSessionId?: string,
  mainWorld?: number,
): Promise<{ element: PickedElement; target: number }> {
  await pickSession.DOM.scrollIntoViewIfNeeded({ backendNodeId: picked }).catch(
    () => {},
  )
  const match = await nearestRef(
    browser,
    pageId,
    pickSession,
    picked,
    pickedSessionId,
    mainSessionId,
  )
  const backendNodeId = match.target
  const identity = match.role
    ? { role: match.role, name: match.name ?? '' }
    : ((await axIdentity(pickSession, backendNodeId).catch(
        () => undefined,
      )) ?? {
        role: '',
        name: '',
      })

  const resolved = await pickSession.DOM.resolveNode({
    backendNodeId,
    ...(pickSession === session && mainWorld !== undefined
      ? { executionContextId: mainWorld }
      : {}),
  })
  const objectId = resolved.object?.objectId
  const box = objectId
    ? ((
        await pickSession.Runtime.callFunctionOn({
          functionDeclaration: DESCRIBE_FN,
          objectId,
          returnByValue: true,
        })
      ).result?.value as
        | {
            tag: string
            text: string
            x: number
            y: number
            width: number
            height: number
          }
        | undefined)
    : undefined
  if (objectId)
    await pickSession.Runtime.releaseObject({ objectId }).catch(() => {})

  let crop: PickedElement['crop']
  if (box && box.width > 0 && box.height > 0) {
    const clip = await buildRegionClip(session, {
      x: box.x - CROP_PADDING,
      y: box.y - CROP_PADDING,
      width: box.width + CROP_PADDING * 2,
      height: box.height + CROP_PADDING * 2,
      scale: 1,
    })
    if (typeof clip !== 'string') {
      const shot = await runExclusiveScreenshotCapture(session, () =>
        captureInTime(session, {
          format: 'png',
          clip: chromeClip(clip),
        }),
      )
      if (shot.data) crop = { data: shot.data, mimeType: 'image/png' }
    }
  }
  const location = await session.Runtime.evaluate({
    expression: 'location.href',
    returnByValue: true,
  })
  const element: PickedElement = {
    status: 'picked',
    url:
      typeof location.result?.value === 'string' ? location.result.value : '',
    ...(match.ref && { ref: match.ref }),
    role: identity.role,
    name: identity.name,
    ...(box && {
      tag: box.tag,
      text: box.text,
      bbox: {
        x: Math.round(box.x),
        y: Math.round(box.y),
        width: Math.round(box.width),
        height: Math.round(box.height),
      },
    }),
    ...(crop && { crop }),
  }
  return { element, target: backendNodeId }
}

/**
 * Lets the user pick one element on the page. Resolves when they click one,
 * press Esc, or `signal` aborts (then the picker is switched off). There is
 * no time limit: the user decides when.
 */
export async function pickElement(
  browser: BrowserSession,
  pageId: number,
  options: { prompt?: string; signal?: AbortSignal } = {},
): Promise<PickOutcome> {
  const page = await browser.pages.getSession(pageId)
  const session = page.session
  const mainSessionId = page.sessionId
  const frameAware = browser as BrowserSession & {
    pageSessions?: (pageId: number) => Array<{
      sessionId?: string
      session: ProtocolApi
    }>
    onPageSessionEvent?: (
      pageId: number,
      method: string,
      handler: (params: unknown, sessionId: string) => void,
    ) => (() => void) | null
  }
  const listed =
    typeof frameAware.pageSessions === 'function'
      ? frameAware.pageSessions(pageId)
      : []
  const targets: Array<{ sessionId?: string; session: ProtocolApi }> = []
  for (const target of [{ sessionId: mainSessionId, session }, ...listed]) {
    if (
      target.sessionId &&
      targets.some((t) => t.sessionId === target.sessionId)
    )
      continue
    if (targets.some((t) => t.session === target.session)) continue
    targets.push(target)
  }
  const binding = `__rooPoint_${crypto.randomUUID().replace(/-/g, '')}`
  const unsubscribers: Array<() => void> = []
  let settle: (outcome: {
    picked?: number
    pickedSessionId?: string
    reason?: string
  }) => void = () => {}
  const settled = new Promise<{
    picked?: number
    pickedSessionId?: string
    reason?: string
  }>((resolve) => {
    settle = resolve
  })
  const listen = (
    method: string,
    handler: (params: unknown, sessionId?: string) => void,
  ) => {
    const off =
      typeof frameAware.onPageSessionEvent === 'function'
        ? (frameAware.onPageSessionEvent(pageId, method, (params, sessionId) =>
            handler(params, sessionId),
          ) ??
          browser.pageUi.onPageEvent(pageId, method, (params) =>
            handler(params, mainSessionId),
          ))
        : browser.pageUi.onPageEvent(pageId, method, (params) =>
            handler(params, mainSessionId),
          )
    if (off) unsubscribers.push(off)
    return off
  }

  const pickedOff = listen('Overlay.inspectNodeRequested', (params, sid) => {
    const id = (params as { backendNodeId?: number }).backendNodeId
    if (typeof id === 'number') settle({ picked: id, pickedSessionId: sid })
  })
  if (!pickedOff) {
    throw new Error('Cannot listen to this tab; reload it and try again.')
  }
  listen('Page.frameNavigated', (params) => {
    const frame = (params as { frame?: { parentId?: string } }).frame
    if (frame && !frame.parentId) settle({ reason: 'The page changed.' })
  })
  listen('Overlay.inspectModeCanceled', () =>
    settle({ reason: 'The picker was closed.' }),
  )
  listen('Runtime.bindingCalled', (params) => {
    if ((params as { name?: string }).name === binding) {
      settle({ reason: 'The user pressed Esc.' })
    }
  })
  const onAbort = () => settle({ reason: 'Stopped.' })
  options.signal?.addEventListener('abort', onAbort, { once: true })
  if (options.signal?.aborted) onAbort()

  try {
    for (const target of targets) {
      if (target.session === session) {
        await target.session.DOM.enable()
        await target.session.Overlay.enable()
        await target.session.Runtime.enable()
      } else {
        await target.session.DOM.enable().catch(() => {})
        await target.session.Overlay.enable().catch(() => {})
        await target.session.Runtime.enable().catch(() => {})
      }
    }
    await session.Runtime.addBinding({
      name: binding,
      executionContextName: WORLD,
    })
    const world = await session.Page.createIsolatedWorld({
      frameId: await mainFrameId(session),
      worldName: WORLD,
    })
    const prompt = (options.prompt ?? '').trim().slice(0, MAX_PROMPT_CHARS)
    await session.Runtime.callFunctionOn({
      functionDeclaration: BANNER_FN,
      executionContextId: world.executionContextId,
      arguments: [
        {
          value: `Roo: ${prompt || 'click the element you mean'}  ·  Esc to cancel`,
        },
        { value: BANNER_ATTR },
        { value: binding },
      ],
      returnByValue: true,
    })
    for (const target of targets) {
      const inspect = target.session.Overlay.setInspectMode({
        mode: 'searchForNode',
        highlightConfig: {
          showInfo: true,
          showAccessibilityInfo: true,
          contentColor: { r: 249, g: 115, b: 22, a: 0.2 },
          borderColor: { r: 249, g: 115, b: 22, a: 0.9 },
        },
      })
      if (target.session === session) await inspect
      else await inspect.catch(() => {})
    }

    const outcome = await settled
    const stopSessions = targets.map((target) => target.session)
    await stopPicker(stopSessions, session, binding)
    if (outcome.picked === undefined) {
      return { status: 'cancelled', reason: outcome.reason ?? 'Cancelled.' }
    }
    const pickedSession =
      targets.find((target) => target.sessionId === outcome.pickedSessionId)
        ?.session ?? session
    const { element, target } = await describePick(
      browser,
      pageId,
      session,
      pickedSession,
      outcome.picked,
      outcome.pickedSessionId,
      mainSessionId,
      world.executionContextId,
    )
    await flash(
      pickedSession,
      target,
      element.name ? `You picked: ${element.name}` : 'You picked this',
    ).catch(() => {})
    return element
  } finally {
    options.signal?.removeEventListener('abort', onAbort)
    for (const off of unsubscribers) off()
    await stopPicker(
      targets.map((target) => target.session),
      session,
      binding,
    )
  }
}

async function stopPicker(
  sessions: ProtocolApi[],
  mainSession: ProtocolApi,
  binding: string,
) {
  // Chromium refuses 'none' without a highlightConfig, and then the picker
  // stays on and swallows every later click on the tab.
  await Promise.all(
    sessions.map((session) =>
      session.Overlay.setInspectMode({
        mode: 'none',
        highlightConfig: {},
      }).catch(() => {}),
    ),
  )
  await mainSession.Runtime.removeBinding({ name: binding }).catch(() => {})
  await mainSession.Runtime.evaluate({
    expression: `document.querySelectorAll('[${BANNER_ATTR}]').forEach(function(e){e.remove()})`,
  }).catch(() => {})
}

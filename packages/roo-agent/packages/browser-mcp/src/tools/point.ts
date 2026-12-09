import type { BrowserSession } from '@roo/browser-core/core/session'
import type { ProtocolApi } from '@roo/cdp-protocol/protocol-api'
import { z } from 'zod/v4'
import { axIdentity } from '../action-cache/locator'
import { defineTool, errorResult, textResult } from './framework'
import { OVERLAY_FN } from './highlight'
import { pageMarksKey } from './marks-store'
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
const MAX_PROMPT_CHARS = 200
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

const DESCRIBE_FN = `function(){var r=this.getBoundingClientRect();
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
): Promise<RefMatch> {
  const observer = browser.observe(pageId)
  await observer.snapshot()
  const chain = await ancestorIds(session, picked).catch(() => [picked])
  for (const id of chain) {
    for (const [ref, entry] of observer.lastRefs.byRef) {
      if (entry.backendNodeId === id && entry.frameId === undefined) {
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
  picked: number,
): Promise<{ element: PickedElement; target: number }> {
  await session.DOM.scrollIntoViewIfNeeded({ backendNodeId: picked }).catch(
    () => {},
  )
  const match = await nearestRef(browser, pageId, session, picked)
  const backendNodeId = match.target
  const identity = match.role
    ? { role: match.role, name: match.name ?? '' }
    : ((await axIdentity(session, backendNodeId).catch(() => undefined)) ?? {
        role: '',
        name: '',
      })

  const resolved = await session.DOM.resolveNode({ backendNodeId })
  const objectId = resolved.object?.objectId
  const box = objectId
    ? ((
        await session.Runtime.callFunctionOn({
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
    await session.Runtime.releaseObject({ objectId }).catch(() => {})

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
      const shot = await session.Page.captureScreenshot({ format: 'png', clip })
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
  const { session } = await browser.pages.getSession(pageId)
  const binding = `__rooPoint_${crypto.randomUUID().replace(/-/g, '')}`
  const unsubscribers: Array<() => void> = []
  let settle: (outcome: { picked?: number; reason?: string }) => void = () => {}
  const settled = new Promise<{ picked?: number; reason?: string }>(
    (resolve) => {
      settle = resolve
    },
  )
  const listen = (method: string, handler: (params: unknown) => void) => {
    const off = browser.pageUi.onPageEvent(pageId, method, handler)
    if (off) unsubscribers.push(off)
    return off
  }

  const pickedOff = listen('Overlay.inspectNodeRequested', (params) => {
    const id = (params as { backendNodeId?: number }).backendNodeId
    if (typeof id === 'number') settle({ picked: id })
  })
  if (!pickedOff) {
    throw new Error('Cannot listen to this tab; reload it and try again.')
  }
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
    await session.DOM.enable()
    await session.Overlay.enable()
    await session.Runtime.enable()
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
    await session.Overlay.setInspectMode({
      mode: 'searchForNode',
      highlightConfig: {
        showInfo: true,
        showAccessibilityInfo: true,
        contentColor: { r: 249, g: 115, b: 22, a: 0.2 },
        borderColor: { r: 249, g: 115, b: 22, a: 0.9 },
      },
    })

    const outcome = await settled
    await stopPicker(session, binding)
    if (outcome.picked === undefined) {
      return { status: 'cancelled', reason: outcome.reason ?? 'Cancelled.' }
    }
    const { element, target } = await describePick(
      browser,
      pageId,
      session,
      outcome.picked,
    )
    await flash(
      session,
      target,
      element.name ? `You picked: ${element.name}` : 'You picked this',
    ).catch(() => {})
    return element
  } finally {
    options.signal?.removeEventListener('abort', onAbort)
    for (const off of unsubscribers) off()
    await stopPicker(session, binding)
  }
}

async function stopPicker(session: ProtocolApi, binding: string) {
  await session.Overlay.setInspectMode({ mode: 'none' }).catch(() => {})
  await session.Runtime.removeBinding({ name: binding }).catch(() => {})
  await session.Runtime.evaluate({
    expression: `document.querySelectorAll('[${BANNER_ATTR}]').forEach(function(e){e.remove()})`,
  }).catch(() => {})
}

/** One pick the agent is waiting on per page, kept across `wait` calls. */
interface PendingPick {
  promise: Promise<PickOutcome>
  abort: AbortController
}
const pendingPicks = new Map<string, PendingPick>()

/** Margin under the client's call budget for returning "still waiting". */
const BUDGET_MARGIN_MS = 5_000
const MIN_WAIT_MS = 1_000

type WaitResult = { done: true; outcome: PickOutcome } | { done: false }

async function waitWithin(
  pick: PendingPick,
  budgetMs: number | undefined,
  signal: AbortSignal | undefined,
): Promise<WaitResult> {
  const waits: Array<Promise<WaitResult>> = [
    pick.promise.then((outcome) => ({ done: true as const, outcome })),
  ]
  let timer: ReturnType<typeof setTimeout> | undefined
  if (budgetMs !== undefined) {
    const ms = Math.max(MIN_WAIT_MS, budgetMs - BUDGET_MARGIN_MS)
    waits.push(
      new Promise((resolve) => {
        timer = setTimeout(() => resolve({ done: false }), ms)
      }),
    )
  }
  // The agent's Stop cancels the picker too.
  const onAbort = () => pick.abort.abort()
  signal?.addEventListener('abort', onAbort, { once: true })
  try {
    return await Promise.race(waits)
  } finally {
    if (timer) clearTimeout(timer)
    signal?.removeEventListener('abort', onAbort)
  }
}

export const point = defineTool({
  name: 'point',
  description:
    'Ask the user to point at something on the page: the tab shows a banner with your prompt and the browser\'s element picker; the user clicks the element they mean (the click is not passed to the page) or presses Esc. Returns its ref, role, name and a screenshot crop. Use it when the user says "this", "that button" or "fix this" and you cannot tell which element they mean. Focus the tab first (tabs action=focus) so they see it. To confirm a guess instead, use highlight on the ref and ask. If the result says it is still waiting, call point action=wait.',
  input: z
    .object({
      page: z.number().int().describe('Page id from `tabs`.'),
      action: z.enum(['ask', 'wait', 'cancel']).default('ask'),
      prompt: z
        .string()
        .max(MAX_PROMPT_CHARS)
        .optional()
        .describe(
          'What to click, shown on the page, e.g. "the chart that looks wrong".',
        ),
    })
    .strict(),
  annotations: { title: 'Ask the user to point', readOnlyHint: true },
  handler: async (args, ctx, response) => {
    const key = pageMarksKey(ctx.session, args.page)
    const existing = pendingPicks.get(key)
    if (args.action === 'cancel') {
      existing?.abort.abort()
      pendingPicks.delete(key)
      return textResult('Stopped asking the user to point.', {
        page: args.page,
        status: 'cancelled',
      })
    }
    let pick = existing
    if (args.action === 'ask') {
      if (existing) {
        return errorResult(
          'point: already waiting for the user to point on this page; call point action=wait, or action=cancel first.',
        )
      }
      const abort = new AbortController()
      pick = {
        abort,
        promise: pickElement(ctx.session, args.page, {
          prompt: args.prompt,
          signal: abort.signal,
        }),
      }
      pendingPicks.set(key, pick)
      pick.promise
        .catch(() => undefined)
        .finally(() => {
          if (pendingPicks.get(key) === pick) pendingPicks.delete(key)
        })
    }
    if (!pick) {
      return errorResult(
        'point: nothing to wait for on this page; call point action=ask.',
      )
    }

    const waited = await waitWithin(pick, ctx.callBudgetMs, ctx.signal)
    if (!waited.done) {
      return textResult(
        'Still waiting for the user to point at something. Call point action=wait to keep waiting.',
        { page: args.page, status: 'waiting' },
      )
    }
    const outcome = waited.outcome
    if (outcome.status === 'cancelled') {
      return textResult(
        `The user did not point at anything: ${outcome.reason}`,
        {
          page: args.page,
          status: 'cancelled',
        },
      )
    }
    const who = `${outcome.role || outcome.tag || 'element'}${outcome.name ? ` "${outcome.name}"` : ''}`
    response.text(
      [
        `The user pointed at ${who}${outcome.ref ? ` [ref=${outcome.ref}]` : ' (no ref; it is not in the snapshot)'} on ${outcome.url}.`,
        ...(outcome.text && outcome.text !== outcome.name
          ? [`Its text: ${outcome.text}`]
          : []),
        outcome.ref
          ? 'If you are unsure it is what they meant, highlight that ref and ask.'
          : '',
      ]
        .filter(Boolean)
        .join('\n'),
    )
    if (outcome.crop) response.image(outcome.crop.data, outcome.crop.mimeType)
    response.data({
      page: args.page,
      status: 'picked',
      ref: outcome.ref,
      role: outcome.role,
      name: outcome.name,
      url: outcome.url,
      bbox: outcome.bbox,
    })
    return undefined
  },
})

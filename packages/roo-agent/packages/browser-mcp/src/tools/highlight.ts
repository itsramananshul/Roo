import type { Observer } from '@roo/browser-core/core/observer/observer'
import { readScrollOffsets } from '@roo/browser-core/core/screenshot-geometry'
import { VISIBLE_RECT_FN } from '@roo/browser-core/core/screenshot-visible-rect'
import type { ProtocolApi } from '@roo/cdp-protocol/protocol-api'
import { z } from 'zod/v4'
import { boxFromQuad } from './find'
import { defineTool, errorResult, textResult } from './framework'

/**
 * Shows the user where something is: outlines elements (by ref) or boxes with
 * a label, drawn by script in an isolated world so page scripts cannot reach
 * its state. The overlay lives in a closed shadow root, follows the elements
 * as the page scrolls, and removes itself on the next navigation (including
 * same-document URL changes) or on `clear`.
 */

const WORLD_NAME = 'roo-highlight'
const HOST_ATTR = 'data-roo-highlight'
const MAX_TARGETS = 20
const DEFAULT_COLOR = '#f97316'

const target = z
  .object({
    ref: z
      .string()
      .max(32)
      .optional()
      .describe('Element ref from the last snapshot.'),
    x: z
      .number()
      .optional()
      .describe('Box left in viewport CSS px (instead of ref).'),
    y: z.number().optional(),
    width: z.number().positive().max(20_000).optional(),
    height: z.number().positive().max(20_000).optional(),
    label: z
      .string()
      .max(120)
      .optional()
      .describe('Text shown on the outline; defaults to the element name.'),
  })
  .strict()

type Target = z.infer<typeof target>

interface OverlaySpec {
  arg: number | null
  x?: number
  y?: number
  width?: number
  height?: number
  label: string
}

export const highlight = defineTool({
  name: 'highlight',
  description:
    'Show the user where something is on the page: draw a visible outline with a label around elements (by ref) or boxes (viewport CSS px). Scrolls the first target into view. The outline follows the element while the page scrolls and disappears on the next navigation, after durationMs if given, or with action=clear. Pair with tabs action=focus so the user sees the tab. Purely visual: nothing on the page is clicked or changed.',
  input: z
    .object({
      page: z.number().int().describe('Page id from `tabs`.'),
      action: z.enum(['show', 'clear']).default('show'),
      targets: z
        .array(target)
        .max(MAX_TARGETS)
        .optional()
        .describe('What to outline (show).'),
      color: z
        .string()
        .regex(/^#[0-9a-fA-F]{6}$/)
        .optional()
        .describe(`Outline color as #rrggbb (default ${DEFAULT_COLOR}).`),
      scroll: z
        .boolean()
        .optional()
        .describe('Scroll the first target into view (default true).'),
      durationMs: z
        .number()
        .int()
        .min(500)
        .max(600_000)
        .optional()
        .describe(
          'Remove the outline after this long; default: keep until navigation or clear.',
        ),
    })
    .strict(),
  annotations: { title: 'Highlight on page', readOnlyHint: true },
  handler: async (args, ctx) => {
    const { session: pageSession } = await ctx.session.pages.getSession(
      args.page,
    )
    if (args.action === 'clear') {
      await clearOverlay(pageSession)
      return textResult('Cleared highlights.', {
        page: args.page,
        cleared: true,
      })
    }
    const targets = args.targets ?? []
    if (targets.length === 0) {
      return errorResult(
        'highlight: give targets (refs or boxes) to show, or action=clear.',
      )
    }
    const invalid = targets.findIndex((t) => !isValidTarget(t))
    if (invalid >= 0) {
      return errorResult(
        `highlight: targets[${invalid}] needs a ref, or x, y, width and height.`,
      )
    }

    const world = await isolatedWorld(pageSession)
    const originScroll = await readScrollOffsets(pageSession).catch(() => ({
      x: 0,
      y: 0,
    }))
    const { specs, elementArgs, skipped } = await resolveTargets(
      ctx.session.observe(args.page),
      pageSession,
      world,
      targets,
      args.scroll !== false,
      originScroll,
    )

    if (specs.length === 0) {
      return errorResult(
        `highlight: nothing to show; skipped ${skipped.join(', ')}.`,
      )
    }
    const shown = await pageSession.Runtime.callFunctionOn({
      functionDeclaration: OVERLAY_FN,
      executionContextId: world,
      arguments: [
        { value: specs },
        { value: args.color ?? DEFAULT_COLOR },
        { value: args.durationMs ?? 0 },
        { value: HOST_ATTR },
        ...elementArgs,
      ],
      returnByValue: true,
    })
    if (shown.exceptionDetails) {
      return errorResult(
        `highlight: ${shown.exceptionDetails.exception?.description ?? shown.exceptionDetails.text}`,
      )
    }
    const count = Number(shown.result?.value ?? specs.length)
    return textResult(
      [
        `Highlighted ${count} target(s); it stays until the next navigation${args.durationMs ? ` or ${args.durationMs} ms` : ''} or highlight action=clear.`,
        ...(skipped.length > 0 ? [`Skipped: ${skipped.join(', ')}`] : []),
      ].join('\n'),
      { page: args.page, shown: count, ...(skipped.length > 0 && { skipped }) },
    )
  },
})

interface ResolvedTargets {
  specs: OverlaySpec[]
  elementArgs: Array<{ objectId: string }>
  skipped: string[]
}

/** Turns targets into overlay specs, with element handles in the isolated world. */
async function resolveTargets(
  observer: Observer,
  pageSession: ProtocolApi,
  world: number,
  targets: readonly Target[],
  scrollFirst: boolean,
  originScroll: { x: number; y: number },
): Promise<ResolvedTargets> {
  const out: ResolvedTargets = { specs: [], elementArgs: [], skipped: [] }
  let scrolled = !scrollFirst
  for (const item of targets) {
    if (item.ref === undefined) {
      out.specs.push({
        arg: null,
        x: (item.x ?? 0) + originScroll.x,
        y: (item.y ?? 0) + originScroll.y,
        width: item.width,
        height: item.height,
        label: item.label ?? '',
      })
      continue
    }
    const entry = observer.lastRefs.get(item.ref)
    const label = item.label ?? entry?.name ?? item.ref
    try {
      const { session, backendNodeId } = await observer.resolveRef(item.ref)
      if (!scrolled) {
        await session.DOM.scrollIntoViewIfNeeded({ backendNodeId }).catch(
          () => {},
        )
        scrolled = true
      }
      if (session !== pageSession) {
        out.skipped.push(`${item.ref} (inside a cross-site frame)`)
        continue
      }
      const spec = await elementSpec(
        pageSession,
        world,
        backendNodeId,
        label,
        entry?.frameId !== undefined,
        out,
      )
      if (spec) out.specs.push(spec)
      else out.skipped.push(`${item.ref} (not rendered)`)
    } catch (error) {
      out.skipped.push(
        `${item.ref} (${error instanceof Error ? error.message : String(error)})`,
      )
    }
  }
  return out
}

async function elementSpec(
  pageSession: ProtocolApi,
  world: number,
  backendNodeId: number,
  label: string,
  inFrame: boolean,
  out: ResolvedTargets,
): Promise<OverlaySpec | undefined> {
  const resolved = await pageSession.DOM.resolveNode({
    backendNodeId,
    executionContextId: world,
  }).catch(() => undefined)
  const objectId = resolved?.object?.objectId
  if (objectId && (!inFrame || (await canFollow(pageSession, objectId)))) {
    if (!(await isRendered(pageSession, objectId))) return undefined
    out.elementArgs.push({ objectId })
    return { arg: out.elementArgs.length - 1, label }
  }
  // Frames the page's scripts cannot see into: draw a document-anchored box from the element's quad.
  const quads = await pageSession.DOM.getContentQuads({ backendNodeId })
  const quad = quads.quads?.[0] as unknown as number[] | undefined
  if (!quad) return undefined
  const { x, y, width, height } = boxFromQuad(quad, undefined)
  // Quads are viewport-relative; plain specs are anchored in document space.
  const scroll = await readScrollOffsets(pageSession).catch(() => ({
    x: 0,
    y: 0,
  }))
  return { arg: null, x: x + scroll.x, y: y + scroll.y, width, height, label }
}

/** Whether the element still has a box on the page, rather than being hidden. */
async function isRendered(
  pageSession: ProtocolApi,
  objectId: string,
): Promise<boolean> {
  const found = await pageSession.Runtime.callFunctionOn({
    functionDeclaration:
      'function(){var r=this.getBoundingClientRect();return r.width>0&&r.height>0&&this.getClientRects().length>0}',
    objectId,
    returnByValue: true,
  }).catch(() => undefined)
  return found?.result?.value !== false
}

/** Whether the overlay can work out where an element inside a frame is on the page. */
async function canFollow(
  pageSession: ProtocolApi,
  objectId: string,
): Promise<boolean> {
  const found = await pageSession.Runtime.callFunctionOn({
    functionDeclaration: `function(){return !!(${PAGE_RECT_FN})(this)}`,
    objectId,
    returnByValue: true,
  }).catch(() => undefined)
  return found?.result?.value === true
}

function isValidTarget(item: Target): boolean {
  if (item.ref !== undefined) return true
  return (
    item.x !== undefined &&
    item.y !== undefined &&
    item.width !== undefined &&
    item.height !== undefined
  )
}

async function isolatedWorld(session: ProtocolApi): Promise<number> {
  const tree = await session.Page.getFrameTree()
  const frameId = (tree.frameTree as { frame: { id: string } }).frame.id
  const world = await session.Page.createIsolatedWorld({
    frameId,
    worldName: WORLD_NAME,
  })
  return world.executionContextId
}

/** Removes every overlay host; each overlay's update loop stops once its host is detached. */
async function clearOverlay(session: ProtocolApi): Promise<void> {
  await session.Runtime.evaluate({
    expression: `document.querySelectorAll('[${HOST_ATTR}]').forEach(function(e){e.remove()})`,
    returnByValue: true,
  })
}

/**
 * An element's box in the page's viewport. getBoundingClientRect alone counts
 * from the element's own frame, so the place of every frame around it is
 * added. Undefined when a frame is gone or belongs to another origin.
 */
export const PAGE_RECT_FN = `function(el){
  var r=el.getBoundingClientRect(),left=r.left,top=r.top,width=r.width,height=r.height;
  for(var w=el.ownerDocument.defaultView;w!==window;w=f.ownerDocument.defaultView){
    var f=w&&w.frameElement;if(!f)return undefined;
    var o=f.getBoundingClientRect(),s=getComputedStyle(f);
    var sx=f.offsetWidth?o.width/f.offsetWidth:1,sy=f.offsetHeight?o.height/f.offsetHeight:1;
    left=o.left+(f.clientLeft+(parseFloat(s.paddingLeft)||0)+left)*sx;
    top=o.top+(f.clientTop+(parseFloat(s.paddingTop)||0)+top)*sy;
    width*=sx;height*=sy;
  }
  return {left:left,top:top,width:width,height:height};
}`

/**
 * The visible part of an element on the page, also inside same-site frames,
 * or undefined when a scrolling list or another box cuts it out of view.
 */
export const PAGE_VISIBLE_RECT_FN = `function(el){
  var r=(${VISIBLE_RECT_FN}).call(el,false);
  if(!r)return undefined;
  var left=r.x,top=r.y,width=r.width,height=r.height;
  for(var w=el.ownerDocument.defaultView;w!==window;){
    var f=w&&w.frameElement;if(!f)return undefined;
    var o=f.getBoundingClientRect(),s=getComputedStyle(f);
    var sx=f.offsetWidth?o.width/f.offsetWidth:1,sy=f.offsetHeight?o.height/f.offsetHeight:1;
    left=o.left+(f.clientLeft+(parseFloat(s.paddingLeft)||0)+left)*sx;
    top=o.top+(f.clientTop+(parseFloat(s.paddingTop)||0)+top)*sy;
    width*=sx;height*=sy;
    w=f.ownerDocument.defaultView;
  }
  return {left:left,top:top,width:width,height:height};
}`

/**
 * Runs in the isolated world. Draws one box per spec in a closed shadow root;
 * element boxes track their visible part every frame, plain boxes stay
 * anchored to the document position they were given at.
 */
export const OVERLAY_FN = `function(specs,color,durationMs,attr){
  var els=Array.prototype.slice.call(arguments,4),pageVisibleRect=${PAGE_VISIBLE_RECT_FN};
  document.querySelectorAll('['+attr+']').forEach(function(e){e.remove()});
  var host=document.createElement('roo-highlight');host.setAttribute(attr,'');
  host.setAttribute('popover','manual');
  host.style.cssText='all:initial;display:block;position:fixed;left:0;top:0;width:0;height:0;border:0;padding:0;margin:0;overflow:visible;background:transparent;pointer-events:none;z-index:2147483647;';
  var root=host.attachShadow({mode:'closed'});
  var boxes=specs.map(function(s){
    var b=document.createElement('div');
    b.style.cssText='position:fixed;box-sizing:border-box;border:3px solid '+color+';border-radius:6px;'+
      'box-shadow:0 0 0 3px '+color+'40,0 0 16px '+color+'aa;pointer-events:none;display:none;';
    var l=document.createElement('div');l.textContent=s.label||'';
    l.style.cssText='position:absolute;left:-3px;background:'+color+';color:#fff;font:600 12px/18px system-ui,-apple-system,sans-serif;'+
      'padding:1px 7px;border-radius:5px;white-space:nowrap;max-width:min(320px,calc(100vw - 8px));overflow:hidden;text-overflow:ellipsis;';
    if(!s.label)l.style.display='none';
    b.appendChild(l);root.appendChild(b);
    return {b:b,l:l,s:s,el:s.arg===null?null:els[s.arg],dx:s.x||0,dy:s.y||0};
  });
  document.documentElement.appendChild(host);
  if(host.showPopover){try{host.showPopover();}catch(e){}}
  var href=location.href,stopped=false,timer=0,watch=0;
  function stop(){if(stopped)return;stopped=true;if(timer)clearTimeout(timer);clearInterval(watch);
    removeEventListener('scroll',update,true);removeEventListener('resize',update);host.remove();}
  function check(){if(!host.isConnected||location.href!==href){stop();return false;}return true;}
  function update(){
    if(stopped||!check())return;
    for(var i=0;i<boxes.length;i++){var x=boxes[i],r;
      if(x.el){r=x.el.isConnected?pageVisibleRect(x.el):undefined;if(!r){x.b.style.display='none';continue;}}
      else r={left:x.dx-window.scrollX,top:x.dy-window.scrollY,width:x.s.width,height:x.s.height};
      if(r.left+r.width<=0||r.top+r.height<=0||r.left>=window.innerWidth||r.top>=window.innerHeight){x.b.style.display='none';continue;}
      var pad=4;x.b.style.display='block';
      x.b.style.left=(r.left-pad)+'px';x.b.style.top=(r.top-pad)+'px';
      x.b.style.width=(r.width+2*pad)+'px';x.b.style.height=(r.height+2*pad)+'px';
      if(x.l.style.display==='none')continue;
      var boxLeft=r.left-pad,labelH=x.l.offsetHeight||20;
      var labelTop=labelTopFor(r,pad,labelH,window.innerHeight);
      x.l.style.top=labelTop;
      var labelWidth=x.l.offsetWidth||0,labelLeft=-3;
      if(boxLeft+labelLeft+labelWidth>window.innerWidth-4)labelLeft=window.innerWidth-4-labelWidth-boxLeft;
      if(boxLeft+labelLeft<4)labelLeft=4-boxLeft;
      x.l.style.left=labelLeft+'px';
    }
  }
  function labelTopFor(r,pad,labelH,winH){
    if(r.top-pad>=labelH+2)return '-22px';
    if(winH-(r.top+r.height+pad)>=labelH+2)return 'calc(100% + 3px)';
    return '3px';
  }
  function loop(){if(stopped)return;update();requestAnimationFrame(loop);}
  // rAF pauses in hidden tabs, so URL changes (pushState) are also caught by a timer.
  watch=setInterval(check,250);
  addEventListener('scroll',update,true);addEventListener('resize',update);
  loop();
  if(durationMs>0)timer=setTimeout(stop,durationMs);
  return boxes.length;
}`

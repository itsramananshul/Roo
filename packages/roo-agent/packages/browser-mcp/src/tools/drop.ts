import { stat } from 'node:fs/promises'
import { actingOnPage } from '@roo/browser-core/core/actor'
import {
  getElementCenter,
  isPointOnScreen,
} from '@roo/browser-core/core/input/geometry'
import {
  findCoveringElement,
  nodeAt,
} from '@roo/browser-core/core/input/occlusion'
import type { DragDataItem } from '@roo/cdp-protocol/domains/input'
import type { ProtocolApi } from '@roo/cdp-protocol/protocol-api'
import { z } from 'zod/v4'
import { isFrameElement } from './file-receiver'
import {
  abortableDelay,
  defineTool,
  errorResult,
  textResult,
} from './framework'
import { missingUploadFiles } from './upload'
import { requestedUploadFiles } from './upload-files'

/**
 * Drops files or data onto an element, for drag-to-upload zones and editors
 * that have no `<input type=file>`.
 *
 * First a native drag (Input.dispatchDragEvent), dropped only when the target
 * accepts it: an unaccepted native file drop makes the browser open the file.
 * When the page did not receive the files or data that way, a synthetic
 * DragEvent carries a DataTransfer built from real File objects (loaded
 * through DOM.setFileInputFiles on a temporary hidden input).
 */

const MAX_DATA_CHARS = 1_000_000
/** Copy | Link | Move. */
const DRAG_OPERATIONS_ALL = 1 | 2 | 16
/** Lets the page's drag handlers run before the probe is read. */
const SETTLE_MS = 50
/** A drag held still keeps sending dragover; a layer may open under it. */
const MAX_DRAG_OVERS = 8
/** How long a sent native drop may take to reach the page. */
const DROP_WAIT_MS = 1_000

interface DropProbe {
  /** Dragovers the page saw. */
  overs: number
  /** Whether the latest dragover was accepted. */
  accepted: boolean
  /** The page set dropEffect to none, refusing the drop. */
  refused: boolean
  /** Dragovers in a row on the same element. */
  steady: number
  /** The drag is over a file input that takes the files without any script. */
  input: boolean
  drop: boolean
  files: number
  types: string[]
}

/** Null when the page went away after it got the native drop. */
type NativeDrop = DropProbe | null

export const drop = defineTool({
  name: 'drop',
  description:
    'Drop local files, text, HTML or a URL onto an element (ref from the last snapshot) or a point (x and y) when the target is not in the snapshot, like dragging them in from the desktop. Use for drag-and-drop upload zones and editors without a file input; for a real <input type=file> prefer upload. Files are local paths sent as-is, like upload. Tries a native drag first and falls back to a synthetic drop event, reporting which one the page received.',
  input: z
    .object({
      page: z.number().int().describe('Page id from `tabs`.'),
      ref: z
        .string()
        .max(32)
        .optional()
        .describe('Drop target ref, e.g. "e12". Omit when giving x and y.'),
      x: z
        .number()
        .optional()
        .describe(
          'Viewport x coordinate of the drop point; give with y instead of ref.',
        ),
      y: z
        .number()
        .optional()
        .describe(
          'Viewport y coordinate of the drop point; give with x instead of ref.',
        ),
      file: z.string().optional().describe('Single local file path to drop.'),
      files: z
        .array(z.string())
        .max(50)
        .optional()
        .describe('Local file paths to drop.'),
      text: z
        .string()
        .max(MAX_DATA_CHARS)
        .optional()
        .describe('text/plain data.'),
      html: z
        .string()
        .max(MAX_DATA_CHARS)
        .optional()
        .describe('text/html data.'),
      url: z.string().max(8_192).optional().describe('text/uri-list data.'),
    })
    .strict(),
  annotations: {
    title: 'Drop files or data',
    destructiveHint: true,
  },
  handler: async (args, ctx) => {
    const ref = args.ref
    const hasPoint = args.x !== undefined || args.y !== undefined
    if (ref !== undefined && hasPoint) {
      return errorResult('drop: pass either ref or x and y, not both.')
    }
    if (ref === undefined && (args.x === undefined || args.y === undefined)) {
      return errorResult('drop: provide a target ref, or both x and y.')
    }
    const pointTarget =
      args.x !== undefined && args.y !== undefined
        ? { x: args.x, y: args.y }
        : undefined
    const targetInfo: { ref: string } | { x: number; y: number } =
      ref !== undefined ? { ref } : (pointTarget as { x: number; y: number })
    const targetLabel = ref ?? `(${pointTarget?.x}, ${pointTarget?.y})`

    const files = requestedUploadFiles(args)
    const items = dataItems(args)
    if (files.length === 0 && items.length === 0) {
      return errorResult('drop: provide file(s), text, html or url.')
    }
    const missing = await missingUploadFiles(files)
    if (missing) {
      return errorResult(`drop: ${missing}`)
    }
    const folders = await foldersIn(files)

    let session: ProtocolApi
    let backendNodeId: number
    let point: { x: number; y: number }
    if (ref !== undefined) {
      const resolved = await ctx.session.observe(args.page).resolveRef(ref)
      session = resolved.session
      backendNodeId = resolved.backendNodeId
      await session.DOM.scrollIntoViewIfNeeded({ backendNodeId }).catch(
        () => {},
      )
      point = await getElementCenter(session, backendNodeId)
      const cover = await findCoveringElement(session, backendNodeId, point)
      if (cover) {
        return errorResult(
          `drop: target ${ref} is covered by ${cover} at (${Math.round(point.x)}, ${Math.round(point.y)}); a drop there would hit it instead, so nothing was dropped. Dismiss or scroll the covering element away first.`,
        )
      }
    } else {
      const pageSession = await ctx.session.pages.getSession(args.page)
      session = pageSession.session
      point = pointTarget as { x: number; y: number }
      if (!(await isPointOnScreen(session, point))) {
        return errorResult(
          `drop: (${point.x}, ${point.y}) is outside the visible part of the page, so nothing was dropped. Scroll the target into view and give its new coordinates.`,
        )
      }
      const hit = await nodeAt(session, point)
      if (hit === undefined) {
        return errorResult(
          `drop: nothing on the page at (${point.x}, ${point.y}) to receive the drop. Check the coordinates or pass a ref.`,
        )
      }
      const isFrame = await isFrameElement(session, hit).catch(() => undefined)
      if (isFrame === undefined) {
        return errorResult(
          `drop: what was at (${point.x}, ${point.y}) went away before the drop, so nothing was dropped. Take a new snapshot and try again.`,
        )
      }
      if (isFrame) {
        return errorResult(
          `drop: at (${point.x}, ${point.y}) is a frame of another website, which a drop by coordinates cannot reach, so nothing was dropped. Take a snapshot and pass the ref of an element inside that frame.`,
        )
      }
      backendNodeId = hit
    }
    const target = await objectIdFor(session, backendNodeId)

    try {
      const native = await nativeDrop(
        session,
        target,
        point,
        files,
        items,
        ctx.signal,
      )
      if (!native) {
        return textResult(
          `Dropped ${describeDrop(files, items)} on ${targetLabel} via native drag; the page accepted the drop and then reloaded or opened another page, so what it received could not be checked. Do not drop again before a new snapshot shows that it is needed.`,
          {
            page: args.page,
            ...targetInfo,
            via: 'native',
            files: files.length,
            types: items.map((item) => item.mimeType),
            pageLeft: true,
          },
        )
      }
      if (native.refused) {
        return textResult(
          `The drop target ${targetLabel} refused the drop (dragover set dropEffect to "none"), so nothing was dropped.`,
          {
            page: args.page,
            ...targetInfo,
            via: 'native',
            files: files.length,
            types: items.map((item) => item.mimeType),
            refused: true,
            received: {
              files: native.files,
              types: native.types,
              handled: false,
            },
          },
        )
      }
      const delivered =
        native.drop &&
        (files.length === 0 || native.files >= files.length) &&
        (items.length === 0 || native.types.length > 0)
      // A file input got the native drop itself; a second drop could upload twice.
      if (delivered || native.input) {
        return result(
          args.page,
          targetInfo,
          targetLabel,
          'native',
          files,
          items,
          {
            ...native,
            accepted: native.drop,
          },
        )
      }
      if (folders.length > 0) {
        return textResult(
          `The target ${targetLabel} did not receive the folder(s) from a native drop, and a scripted drop cannot carry folders, so nothing was dropped. Check that the target accepts dropped folders; for a folder file input use upload.`,
          {
            page: args.page,
            ...targetInfo,
            via: 'native',
            files: files.length,
            types: items.map((item) => item.mimeType),
            received: {
              files: native.files,
              types: native.types,
              handled: false,
            },
          },
        )
      }

      const synthetic = await syntheticDrop(
        session,
        target,
        point,
        files,
        items,
      )
      return result(
        args.page,
        targetInfo,
        targetLabel,
        'synthetic',
        files,
        items,
        {
          overs: 0,
          accepted: synthetic.handled,
          refused: false,
          steady: 0,
          input: false,
          drop: true,
          files: synthetic.files,
          types: synthetic.types,
        },
        native.accepted
          ? undefined
          : 'The target did not accept a native drag; a synthetic drop event was dispatched instead.',
      )
    } finally {
      await session.Runtime.releaseObject({ objectId: target }).catch(() => {})
    }
  },
})

function describeDrop(files: string[], items: DragDataItem[]): string {
  return [
    ...(files.length > 0 ? [`${files.length} file(s)`] : []),
    ...items.map((item) => item.mimeType),
  ].join(', ')
}

function result(
  page: number,
  targetInfo: { ref: string } | { x: number; y: number },
  targetLabel: string,
  via: 'native' | 'synthetic',
  files: string[],
  items: DragDataItem[],
  probe: DropProbe,
  note?: string,
) {
  const what = describeDrop(files, items)
  // The files in a synthetic event are the tool's own: only a page that
  // handled the event took them.
  if (via === 'synthetic' && !probe.accepted) {
    return textResult(
      [
        `Sent a synthetic drop of ${what} to ${targetLabel}, but the page did not react to it, so probably nothing was dropped. Check the page before saying it worked; for a file input use upload.`,
        ...(note ? [note] : []),
      ].join('\n'),
      {
        page,
        ...targetInfo,
        via,
        files: files.length,
        types: items.map((item) => item.mimeType),
        received: { files: 0, types: [], handled: false },
      },
    )
  }
  const received = probe.files > 0 || probe.types.length > 0
  return textResult(
    [
      `Dropped ${what} on ${targetLabel} via ${via} drag; the page saw ${probe.files} file(s) and types [${probe.types.join(', ')}]${probe.accepted ? ' and handled the drop' : ''}.`,
      ...(note ? [note] : []),
      ...(received ? [] : ['The page received nothing; check the target.']),
    ].join('\n'),
    {
      page,
      ...targetInfo,
      via,
      files: files.length,
      types: items.map((item) => item.mimeType),
      received: {
        files: probe.files,
        types: probe.types,
        handled: probe.accepted,
      },
    },
  )
}

export function dataItems(args: {
  text?: string
  html?: string
  url?: string
}): DragDataItem[] {
  const items: DragDataItem[] = []
  if (args.text !== undefined)
    items.push({ mimeType: 'text/plain', data: args.text })
  if (args.html !== undefined)
    items.push({ mimeType: 'text/html', data: args.html })
  if (args.url !== undefined)
    items.push({ mimeType: 'text/uri-list', data: args.url })
  return items
}

async function foldersIn(files: string[]): Promise<string[]> {
  const folders: string[] = []
  for (const file of files) {
    if ((await stat(file).catch(() => undefined))?.isDirectory()) {
      folders.push(file)
    }
  }
  return folders
}

async function objectIdFor(
  session: ProtocolApi,
  backendNodeId: number,
): Promise<string> {
  const resolved = await session.DOM.resolveNode({ backendNodeId })
  const objectId = resolved.object?.objectId
  if (!objectId) throw new Error('Drop target is gone; take a new snapshot.')
  return objectId
}

// A file input takes dropped files by itself: the page sees no canceled
// dragover and no drop event, only input and change on the element. Inputs
// that would refuse the files don't count, because the browser then opens them.
const INSTALL_PROBE = `function(key,fileCount,itemCount){
  var w=this.ownerDocument.defaultView;
  var rec={overs:0,accepted:false,refused:false,steady:0,input:false,drop:false,files:0,types:[]};
  var last=null;
  function takes(t){return fileCount>0&&t.localName==='input'&&t.type==='file'&&!t.matches(':disabled')&&
    !t.webkitdirectory&&(t.multiple||fileCount===1);}
  function editable(t){if(!t||!t.getAttribute)return false;
    if(t.isContentEditable)return true;
    if(t.localName==='textarea')return !t.matches(':disabled')&&!t.readOnly;
    if(t.localName==='input'){var type=(t.getAttribute('type')||'text').toLowerCase();
      return /^(text|search|url|tel|email|password|number)$/.test(type)&&!t.matches(':disabled')&&!t.readOnly;}
    return false;}
  function took(){rec.drop=true;rec.files=Math.max(rec.files,last.files.length);rec.types=['Files'];}
  function listen(on){if(!last)return;var f=on?'addEventListener':'removeEventListener';
    last[f]('input',took,true);last[f]('change',took,true);}
  function over(e){var ev=e,t=e.composedPath()[0];rec.overs++;rec.steady=t===last?rec.steady+1:1;
    if(rec.input)listen(false);last=t;
    setTimeout(function(){if(!w[key])return;
      rec.input=!ev.defaultPrevented&&takes(t);
      rec.refused=!!(ev.defaultPrevented&&ev.dataTransfer&&ev.dataTransfer.dropEffect==='none');
      rec.accepted=!rec.refused&&(ev.defaultPrevented||rec.input||(itemCount>0&&editable(t)));
      if(rec.input)listen(true);},0);}
  function dropped(e){rec.drop=true;try{var dt=e.dataTransfer;
    rec.files=dt&&dt.files?dt.files.length:0;
    if(dt&&dt.items){var n=0;for(var i=0;i<dt.items.length;i++){if(dt.items[i].kind==='file')n++;}if(n>rec.files)rec.files=n;}
    rec.types=dt?Array.prototype.slice.call(dt.types):[];}catch(_){}}
  w.addEventListener('dragover',over,true);
  w.addEventListener('drop',dropped,true);
  rec.remove=function(){w.removeEventListener('dragover',over,true);w.removeEventListener('drop',dropped,true);
    if(rec.input)listen(false);};
  Object.defineProperty(w,key,{value:rec,configurable:true,enumerable:false});
  return true;
}`

const READ_PROBE = `function(key){
  var w=this.ownerDocument.defaultView;var rec=w[key];
  if(!rec)return null;rec.remove();delete w[key];
  return {overs:rec.overs,accepted:rec.accepted,refused:rec.refused,steady:rec.steady,input:rec.input,drop:rec.drop,files:rec.files,types:rec.types};
}`

async function nativeDrop(
  session: ProtocolApi,
  target: string,
  point: { x: number; y: number },
  files: string[],
  items: DragDataItem[],
  signal?: AbortSignal,
): Promise<NativeDrop> {
  const key = `__rooDropProbe${Math.random().toString(36).slice(2)}`
  await session.Runtime.callFunctionOn({
    functionDeclaration: INSTALL_PROBE,
    objectId: target,
    arguments: [
      { value: key },
      { value: files.length },
      { value: items.length },
    ],
  })
  const data = {
    items,
    ...(files.length > 0 && { files }),
    dragOperationsMask: DRAG_OPERATIONS_ALL,
  }
  let probe: DropProbe | null = null
  let sent = false
  try {
    await session.Input.dispatchDragEvent({ type: 'dragEnter', ...point, data })
    // One dragOver is not enough: the browser spends it on dragenter/dragleave
    // when the page opened a drop layer under the pointer.
    let overs = 0
    let accepted = false
    for (let i = 0; i < MAX_DRAG_OVERS; i++) {
      await session.Input.dispatchDragEvent({
        type: 'dragOver',
        ...point,
        data,
      })
      await abortableDelay(SETTLE_MS, signal)
      const peek = await readProbe(session, target, key, false)
      // No new dragover means the element changed; its answer is still open.
      accepted = !!peek?.accepted && peek.overs > overs
      if ((accepted || peek?.refused) && peek && peek.steady >= 2) break
      overs = peek?.overs ?? 0
    }
    if (accepted) {
      await session.Input.dispatchDragEvent({ type: 'drop', ...point, data })
      sent = true
      for (let waited = 0; waited < DROP_WAIT_MS; waited += SETTLE_MS) {
        await abortableDelay(SETTLE_MS, signal)
        const seen = await readProbe(session, target, key, false).catch(
          () => null,
        )
        if (!seen || seen.drop) break
      }
    } else {
      // Not a drop target: cancel so the browser does not open dropped files.
      await session.Input.dispatchDragEvent({
        type: 'dragCancel',
        ...point,
        data,
      })
    }
  } finally {
    probe = await readProbe(session, target, key, true).catch(() => null)
  }
  // The probe lives in the page: gone after a sent drop means the page is gone.
  if (sent && !probe) return null
  return (
    probe ?? {
      overs: 0,
      accepted: false,
      refused: false,
      steady: 0,
      input: false,
      drop: false,
      files: 0,
      types: [],
    }
  )
}

async function readProbe(
  session: ProtocolApi,
  target: string,
  key: string,
  remove: boolean,
): Promise<DropProbe | null> {
  const result = await session.Runtime.callFunctionOn({
    functionDeclaration: remove
      ? READ_PROBE
      : 'function(key){var r=this.ownerDocument.defaultView[key];return r?{overs:r.overs,accepted:r.accepted,refused:r.refused,steady:r.steady,input:r.input,drop:r.drop,files:r.files,types:r.types}:null}',
    objectId: target,
    arguments: [{ value: key }],
    returnByValue: true,
  })
  return (result.result?.value as DropProbe | null) ?? null
}

const CREATE_FILE_INPUT = `function(){
  var i=this.ownerDocument.createElement('input');i.type='file';i.multiple=true;
  i.setAttribute('data-roo-drop','');i.style.cssText='display:none';
  this.ownerDocument.documentElement.appendChild(i);return i;
}`

const DISPATCH_SYNTHETIC = `function(input,items,x,y){
  var dt=new DataTransfer();
  if(input&&input.files){for(var i=0;i<input.files.length;i++)dt.items.add(input.files[i]);}
  for(var k=0;k<items.length;k++)dt.setData(items[k].mimeType,items[k].data);
  var opts={bubbles:true,cancelable:true,composed:true,dataTransfer:dt,clientX:x,clientY:y};
  this.dispatchEvent(new DragEvent('dragenter',opts));
  this.dispatchEvent(new DragEvent('dragover',opts));
  var ev=new DragEvent('drop',opts);this.dispatchEvent(ev);
  return {files:dt.files.length,types:Array.prototype.slice.call(dt.types),handled:ev.defaultPrevented};
}`

async function syntheticDrop(
  session: ProtocolApi,
  target: string,
  point: { x: number; y: number },
  files: string[],
  items: DragDataItem[],
): Promise<{ files: number; types: string[]; handled: boolean }> {
  let inputId: string | undefined
  try {
    if (files.length > 0) {
      const created = await session.Runtime.callFunctionOn({
        functionDeclaration: CREATE_FILE_INPUT,
        objectId: target,
      })
      inputId = created.result?.objectId
      if (!inputId)
        throw new Error('could not create a file holder in the page')
      const described = await session.DOM.describeNode({ objectId: inputId })
      await session.DOM.setFileInputFiles({
        files,
        backendNodeId: described.node.backendNodeId,
      })
    }
    const dispatched = await actingOnPage(() =>
      session.Runtime.callFunctionOn({
        functionDeclaration: DISPATCH_SYNTHETIC,
        objectId: target,
        arguments: [
          inputId ? { objectId: inputId } : { value: null },
          { value: items },
          { value: point.x },
          { value: point.y },
        ],
        returnByValue: true,
      }),
    )
    if (dispatched.exceptionDetails) {
      throw new Error(
        dispatched.exceptionDetails.exception?.description ??
          dispatched.exceptionDetails.text,
      )
    }
    return dispatched.result?.value as {
      files: number
      types: string[]
      handled: boolean
    }
  } finally {
    if (inputId) {
      await session.Runtime.callFunctionOn({
        functionDeclaration: 'function(){this.remove()}',
        objectId: inputId,
      }).catch(() => {})
      await session.Runtime.releaseObject({ objectId: inputId }).catch(() => {})
    }
  }
}

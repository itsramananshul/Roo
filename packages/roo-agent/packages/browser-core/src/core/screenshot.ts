import type { ProtocolApi } from '@roo/cdp-protocol/protocol-api'
import type { Observer } from './observer/observer'
import { chromeClip, type PageClip, pictureScale } from './page-clip'
import { frameDepths } from './screenshot-frame'
import {
  answerInTime,
  type FullPageClip,
  fullPageClip,
} from './screenshot-full-page'
import {
  clipAnnotations,
  intersectRects,
  parseRect,
  projectAnnotations,
  type RawAnnotation,
  type Rect,
  readScrollOffsets,
  readViewportRect,
} from './screenshot-geometry'
import {
  createOverlayToken,
  injectAnnotationOverlay,
  removeAnnotationOverlay,
} from './screenshot-overlay'
import {
  captureInTime,
  runExclusiveScreenshotCapture,
  ScreenshotUnansweredError,
} from './screenshot-queue'
import { VISIBLE_RECT_WITH_POINT_FN } from './screenshot-visible-rect'
import type { RefEntry } from './snapshot/refs'

export type ScreenshotFormat = 'png' | 'jpeg' | 'webp'

export interface ScreenshotCaptureOptions {
  format?: ScreenshotFormat
  quality?: number
  fullPage?: boolean
  annotate?: boolean
  /** The part to capture, in page pixels. Not used with fullPage. */
  clip?: PageClip
}

export interface ScreenshotAnnotationBox {
  x: number
  y: number
  width: number
  height: number
}

export interface ScreenshotAnnotation {
  ref: string
  number: number
  role: string
  name?: string
  box: ScreenshotAnnotationBox
  /** A point on the element, for clicks; box centre when absent. */
  point?: { x: number; y: number }
}

export interface ScreenshotAnnotationSkip {
  ref: string
  number: number
  role: string
  name?: string
  /** Why no box could be placed for it, e.g. it is in another site's frame. */
  reason: string
}

export interface ScreenshotCaptureResult {
  data: string
  mimeType: string
  annotations: ScreenshotAnnotation[]
  /** Visible elements that could not be numbered, with the reason. */
  skipped?: ScreenshotAnnotationSkip[]
  /** The size in CSS pixels of the page a full-page capture shows, if known. */
  page?: FullPageClip['page']
  /** Set when a full page was too long to capture at its normal size. */
  shrunk?: FullPageClip['shrunk']
  /** Lazy images that had not started loading for a full-page capture. */
  unloadedLazyImages?: number
}

export interface CaptureInput {
  pageSession: ProtocolApi
  observer: Observer
  options: ScreenshotCaptureOptions
}

interface CaptureAttempt<T> {
  params: Parameters<ProtocolApi['Page']['captureScreenshot']>[0]
  meta: T
}

interface CapturedScreenshot<T> {
  result: Awaited<ReturnType<ProtocolApi['Page']['captureScreenshot']>>
  retried: boolean
  meta: T
}

/**
 * Takes the picture, and once more when the first capture failed because its
 * page went away. A capture without an answer is never repeated: Chromium
 * saves and restores the tab's size, emulation and scrollbars around each one,
 * so a second one beside it would restore the changed state for good.
 */
async function captureWithRetry<T>(
  pageSession: ProtocolApi,
  buildAttempt: () => Promise<CaptureAttempt<T>>,
  allowRetry = true,
): Promise<CapturedScreenshot<T>> {
  const first = await buildAttempt()
  try {
    const result = await captureInTime(pageSession, first.params)
    return { result, retried: false, meta: first.meta }
  } catch (error) {
    if (!allowRetry || error instanceof ScreenshotUnansweredError) throw error
  }
  const second = await buildAttempt()
  const result = await captureInTime(pageSession, second.params)
  return { result, retried: true, meta: second.meta }
}

/**
 * Pictures that leave a blank space because they load only when they are
 * scrolled to: by the browser (loading=lazy) or by a script, which keeps the
 * address in another attribute until then.
 */
const COUNT_UNLOADED_LAZY_FN = `(function(){
  var images=document.querySelectorAll('img');
  var pageWidth=document.documentElement.clientWidth;
  // A picture the page hides never loads and leaves no blank space; neither
  // does a tracking pixel or the next slide of a carousel.
  function hasPlace(element){
    var box=element.getClientRects()[0];
    return !!box&&box.width>1&&box.height>1&&box.right>0&&box.left<pageWidth;
  }
  function first(element,names){
    for(var i=0;i<names.length;i++){var value=element.getAttribute(names[i]);if(value)return value}
    return '';
  }
  function isUnloaded(image){
    if((image.getAttribute('loading')||'').toLowerCase()==='lazy'&&!image.complete) return true;
    var src=image.getAttribute('src')||'';
    if(!src&&!image.getAttribute('srcset')&&!image.currentSrc) return true;
    var waiting=first(image,['data-src','data-srcset','data-lazy-src','data-lazy-srcset','data-lazy','data-original']);
    if(!waiting) return false;
    // A stand-in (an inline picture or a single dot), or the real one on its way.
    return !image.complete||image.naturalWidth<=1||/^data:/i.test(image.currentSrc||src);
  }
  var count=0;
  for(var i=0;i<images.length;i++) if(isUnloaded(images[i])&&hasPlace(images[i])) count++;
  var boxes=document.querySelectorAll('[data-bg],[data-background-image]');
  for(var j=0;j<boxes.length;j++){
    var address=first(boxes[j],['data-bg','data-background-image']);
    if(!/[/.]/.test(address)||!hasPlace(boxes[j])) continue;
    if(getComputedStyle(boxes[j]).backgroundImage==='none') count++;
  }
  return {count:count};
})()`

/** Lazy-loaded images still waiting for a scroll, or undefined when unknown. */
async function countUnloadedLazyImages(
  pageSession: ProtocolApi,
): Promise<number | undefined> {
  // Best effort: a page too busy to answer must not hold up its picture.
  const response = await answerInTime(
    pageSession.Runtime.evaluate({
      expression: COUNT_UNLOADED_LAZY_FN,
      returnByValue: true,
    }),
  )
  const count = (response?.result?.value as { count?: unknown } | undefined)
    ?.count
  return typeof count === 'number' ? count : undefined
}

/** Captures a screenshot, optionally painting current snapshot refs into a temporary page overlay. */
export async function captureScreenshotWithAnnotations({
  pageSession,
  observer,
  options,
}: CaptureInput): Promise<ScreenshotCaptureResult> {
  if ((options.annotate ?? false) === false) {
    return runExclusiveScreenshotCapture(pageSession, () =>
      capturePlainScreenshot(pageSession, options),
    )
  }

  return runExclusiveScreenshotCapture(pageSession, () =>
    captureAnnotatedScreenshot({ pageSession, observer, options }),
  )
}

function captureClip(
  options: ScreenshotCaptureOptions,
  whole: FullPageClip | undefined,
) {
  if (options.fullPage) return whole?.clip
  return options.clip && chromeClip(options.clip)
}

async function capturePlainScreenshot(
  pageSession: ProtocolApi,
  options: ScreenshotCaptureOptions,
): Promise<ScreenshotCaptureResult> {
  const format = options.format ?? 'png'
  const fullPage = options.fullPage ?? false
  const buildAttempt = async () => {
    const whole = fullPage ? await fullPageClip(pageSession) : undefined
    const clip = captureClip(options, whole)
    return {
      params: {
        format,
        fromSurface: true,
        ...(format !== 'png' &&
          options.quality !== undefined && { quality: options.quality }),
        captureBeyondViewport: fullPage,
        ...(clip && { clip }),
      },
      meta: { whole },
    }
  }
  const { result, meta } = await captureWithRetry(pageSession, buildAttempt)
  const whole = meta.whole
  const lazy = whole ? await countUnloadedLazyImages(pageSession) : undefined

  return {
    data: result.data,
    mimeType: `image/${format}`,
    annotations: [],
    ...(whole && { page: whole.page }),
    ...(whole?.shrunk && { shrunk: whole.shrunk }),
    ...(lazy ? { unloadedLazyImages: lazy } : {}),
  }
}

async function captureAnnotatedScreenshot({
  pageSession,
  observer,
  options,
}: CaptureInput): Promise<ScreenshotCaptureResult> {
  const format = options.format ?? 'png'
  const fullPage = options.fullPage ?? false
  let annotations: RawAnnotation[] = []
  let skipped: ScreenshotAnnotationSkip[] = []
  let scroll: { x: number; y: number } | undefined
  let overlayInjected = false
  const overlayToken = createOverlayToken()
  const objectGroup = overlayToken
  const objectSessions = new Set<ProtocolApi>()

  try {
    const captureArea = fullPage
      ? undefined
      : options.clip
        ? { x: 0, y: 0, width: options.clip.width, height: options.clip.height }
        : await readViewportRect(pageSession).catch(() => undefined)
    const collected = await collectAnnotations(
      pageSession,
      observer,
      objectGroup,
      objectSessions,
      captureArea,
    )
    annotations = clipAnnotations(collected.annotations, captureArea)
    skipped = collected.skipped
    if (annotations.length > 0) {
      scroll = fullPage
        ? await readScrollOffsets(pageSession).catch(() => undefined)
        : undefined
      await injectAnnotationOverlay(
        pageSession,
        overlayToken,
        fullPage,
        annotations,
        scroll,
      )
      overlayInjected = true
    }

    const buildAttempt = async () => {
      const whole = fullPage ? await fullPageClip(pageSession) : undefined
      const clip = captureClip(options, whole)
      return {
        params: {
          format,
          fromSurface: true,
          ...(format !== 'png' &&
            options.quality !== undefined && { quality: options.quality }),
          captureBeyondViewport: fullPage,
          ...(clip && { clip }),
        },
        meta: { whole },
      }
    }
    const { result, retried, meta } = await captureWithRetry(
      pageSession,
      buildAttempt,
      // Retrying after navigation would pair the new page's picture with
      // boxes collected from the old page.
      annotations.length === 0,
    )
    const whole = meta.whole
    const lazy = whole ? await countUnloadedLazyImages(pageSession) : undefined
    return {
      data: result.data,
      mimeType: `image/${format}`,
      annotations: retried
        ? []
        : projectAnnotations(
            annotations,
            scroll,
            fullPage
              ? whole?.cssScale
              : options.clip && pictureScale(options.clip),
          ),
      ...(skipped.length > 0 && !retried && { skipped }),
      ...(whole && { page: whole.page }),
      ...(whole?.shrunk && { shrunk: whole.shrunk }),
      ...(lazy ? { unloadedLazyImages: lazy } : {}),
    }
  } finally {
    if (overlayInjected) {
      await removeAnnotationOverlay(pageSession, overlayToken).catch(() => {})
    }
    await releaseObjectGroup(objectSessions, objectGroup)
  }
}

interface CollectedAnnotations {
  annotations: RawAnnotation[]
  skipped: ScreenshotAnnotationSkip[]
}

async function collectAnnotations(
  pageSession: ProtocolApi,
  observer: Observer,
  objectGroup: string,
  objectSessions: Set<ProtocolApi>,
  captureArea: Rect | undefined,
): Promise<CollectedAnnotations> {
  const snapshot = await observer.snapshot()
  const entries = [...snapshot.refs.byRef.values()].sort(
    (left, right) => annotationNumber(left.ref) - annotationNumber(right.ref),
  )
  let depths: Promise<Map<string, number>> | undefined
  const depthOf = async (frameId: string) => {
    if (!depths) {
      depths = frameDepths(pageSession).catch(() => new Map<string, number>())
    }
    return (await depths).get(frameId)
  }
  const collected = await Promise.all(
    entries.map((entry) =>
      collectAnnotation(
        pageSession,
        observer,
        objectGroup,
        objectSessions,
        entry,
        captureArea,
        depthOf,
      ),
    ),
  )
  return {
    annotations: collected.flatMap((item) =>
      item.annotation ? [item.annotation] : [],
    ),
    skipped: collected.flatMap((item) => (item.skipped ? [item.skipped] : [])),
  }
}

async function collectAnnotation(
  pageSession: ProtocolApi,
  observer: Observer,
  objectGroup: string,
  objectSessions: Set<ProtocolApi>,
  entry: RefEntry,
  captureArea: Rect | undefined,
  depthOf: (frameId: string) => Promise<number | undefined>,
): Promise<{
  annotation?: RawAnnotation
  skipped?: ScreenshotAnnotationSkip
}> {
  try {
    const resolved = await observer.resolveRef(entry.ref)
    const local = await readElementRect(
      resolved.session,
      resolved.backendNodeId,
      objectGroup,
      objectSessions,
    )
    if (!local) return {}

    let rect: Rect | undefined = local.rect
    if (entry.frameId !== undefined) {
      const projected = await projectFrameRect(
        pageSession,
        objectGroup,
        objectSessions,
        entry.frameId,
        local.rect,
        depthOf,
      )
      if (!projected.rect) {
        // Clipped out of its own frame: just not shown, not a skipped element.
        if (projected.placed) return {}
        if (captureArea && !intersectRects(local.rect, captureArea)) return {}
        const depth = await depthOf(entry.frameId)
        const reason =
          depth === undefined
            ? 'inside a cross-site frame'
            : depth !== 1
              ? 'inside a nested frame'
              : 'its frame could not be placed'
        return {
          skipped: {
            ref: entry.ref,
            number: annotationNumber(entry.ref),
            role: entry.role,
            ...(entry.name && { name: entry.name }),
            reason,
          },
        }
      }
      rect = projected.rect
    }
    if (!rect) return {}

    return {
      annotation: {
        ref: entry.ref,
        number: annotationNumber(entry.ref),
        role: entry.role,
        ...(entry.name && { name: entry.name }),
        rect,
        ...(entry.frameId === undefined &&
          local.point && { point: local.point }),
      },
    }
  } catch {
    return {}
  }
}

async function projectFrameRect(
  pageSession: ProtocolApi,
  objectGroup: string,
  objectSessions: Set<ProtocolApi>,
  frameId: string,
  rect: Rect,
  depthOf: (frameId: string) => Promise<number | undefined>,
): Promise<{ rect?: Rect; placed: boolean }> {
  try {
    if ((await depthOf(frameId)) !== 1) return { placed: false }
    const owner = await pageSession.DOM.getFrameOwner({ frameId })
    const offset = await readFrameContentOffset(
      pageSession,
      owner.backendNodeId,
      objectGroup,
      objectSessions,
    )
    // What the frame itself shows: its page may be longer than the frame.
    const shown = await readElementRect(
      pageSession,
      owner.backendNodeId,
      objectGroup,
      objectSessions,
      true,
    )
    if (!offset || !shown) return { placed: false }
    return {
      placed: true,
      rect: intersectRects(
        {
          x: offset.x + rect.x,
          y: offset.y + rect.y,
          width: rect.width,
          height: rect.height,
        },
        shown.rect,
      ),
    }
  } catch {
    return { placed: false }
  }
}

/** The visible part of an element, in its own frame's viewport. */
async function readElementRect(
  session: ProtocolApi,
  backendNodeId: number,
  objectGroup: string,
  objectSessions: Set<ProtocolApi>,
  inner = false,
): Promise<{ rect: Rect; point?: { x: number; y: number } } | undefined> {
  const objectId = await resolveObjectId(
    session,
    backendNodeId,
    objectGroup,
    objectSessions,
  )
  if (!objectId) return undefined

  const result = await session.Runtime.callFunctionOn({
    functionDeclaration: VISIBLE_RECT_WITH_POINT_FN,
    objectId,
    arguments: [{ value: inner }],
    returnByValue: true,
  })
  const value = result.result?.value
  const rect = parseRect(value)
  if (!rect || rect.width <= 0 || rect.height <= 0) return undefined
  const point = parsePoint(isRecord(value) ? value.point : undefined)
  return { rect, ...(point && { point }) }
}

function parsePoint(value: unknown): { x: number; y: number } | undefined {
  if (!isRecord(value)) return undefined
  const x = value.x
  const y = value.y
  if (
    typeof x !== 'number' ||
    typeof y !== 'number' ||
    !Number.isFinite(x) ||
    !Number.isFinite(y)
  ) {
    return undefined
  }
  return { x, y }
}

async function readFrameContentOffset(
  session: ProtocolApi,
  backendNodeId: number,
  objectGroup: string,
  objectSessions: Set<ProtocolApi>,
): Promise<{ x: number; y: number } | undefined> {
  const objectId = await resolveObjectId(
    session,
    backendNodeId,
    objectGroup,
    objectSessions,
  )
  if (!objectId) return undefined

  const result = await session.Runtime.callFunctionOn({
    functionDeclaration:
      'function(){var r=this.getBoundingClientRect();return{x:r.x+(this.clientLeft||0),y:r.y+(this.clientTop||0)}}',
    objectId,
    returnByValue: true,
  })
  const value = result.result?.value
  if (!isRecord(value)) return undefined
  const x = value.x
  const y = value.y
  if (typeof x !== 'number' || typeof y !== 'number') return undefined
  if (!Number.isFinite(x) || !Number.isFinite(y)) return undefined
  return { x, y }
}

async function resolveObjectId(
  session: ProtocolApi,
  backendNodeId: number,
  objectGroup: string,
  objectSessions: Set<ProtocolApi>,
): Promise<string | undefined> {
  try {
    const resolved = await session.DOM.resolveNode({
      backendNodeId,
      objectGroup,
    })
    const objectId = resolved.object?.objectId
    if (objectId) objectSessions.add(session)
    return objectId
  } catch {
    return undefined
  }
}

async function releaseObjectGroup(
  sessions: Set<ProtocolApi>,
  objectGroup: string,
): Promise<void> {
  await Promise.all(
    [...sessions].map((session) =>
      session.Runtime.releaseObjectGroup({ objectGroup }).catch(() => {}),
    ),
  )
}

function annotationNumber(ref: string): number {
  const number = Number.parseInt(ref.replace(/^e/, ''), 10)
  return Number.isFinite(number) ? number : 0
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

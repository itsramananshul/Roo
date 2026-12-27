import type { ProtocolApi } from '@roo/cdp-protocol/protocol-api'
import type { Observer } from './observer/observer'
import { chromeClip, type PageClip, pictureScale } from './page-clip'
import { frameDepths } from './screenshot-frame'
import { type FullPageClip, fullPageClip } from './screenshot-full-page'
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
import { runExclusiveScreenshotCapture } from './screenshot-queue'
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
}

export interface CaptureInput {
  pageSession: ProtocolApi
  observer: Observer
  options: ScreenshotCaptureOptions
}

/**
 * How long one Page.captureScreenshot waits before trying once more. A
 * capture that is waiting when the page navigates can be left unanswered by
 * Chromium until the CDP request timeout, so a short wait and one retry on
 * the new page keeps the tool responsive. The first capture is not abandoned:
 * a slow page's late answer still counts, and only a capture that never
 * answers fails after a much longer budget.
 */
export const screenshotCaptureTiming = { attemptMs: 1_000 }

/** How many attempt windows a slow capture may take before giving up. */
const CAPTURE_GIVE_UP_FACTOR = 40

interface CaptureAttempt<T> {
  params: Parameters<ProtocolApi['Page']['captureScreenshot']>[0]
  meta: T
}

interface CapturedScreenshot<T> {
  result: Awaited<ReturnType<ProtocolApi['Page']['captureScreenshot']>>
  retried: boolean
  meta: T
}

async function captureScreenshotWithin<T>(
  pageSession: ProtocolApi,
  firstAttempt: CaptureAttempt<T>,
  options: {
    allowRetry?: boolean
    rebuild?: () => Promise<CaptureAttempt<T>>
  } = {},
): Promise<CapturedScreenshot<T>> {
  const attemptMs = screenshotCaptureTiming.attemptMs
  const allowRetry = options.allowRetry ?? true
  return await new Promise<CapturedScreenshot<T>>((resolve, reject) => {
    let settled = false
    let firstPending = true
    let secondStarted = false
    let firstRejected = false
    let secondRejected = false
    let lastError: unknown
    let attemptTimer: ReturnType<typeof setTimeout> | undefined
    let giveUpTimer: ReturnType<typeof setTimeout> | undefined
    const finish = (value?: CapturedScreenshot<T>, error?: unknown) => {
      if (settled) return
      settled = true
      if (attemptTimer) clearTimeout(attemptTimer)
      if (giveUpTimer) clearTimeout(giveUpTimer)
      if (value) {
        resolve(value)
        return
      }
      reject(
        error ??
          lastError ??
          new Error(
            'The page did not answer the screenshot because it is navigating or not responding. Try again once it has loaded.',
          ),
      )
    }
    const checkRejected = () => {
      if (!settled && secondStarted && firstRejected && secondRejected) {
        finish(undefined, lastError)
      }
    }
    const startSecond = () => {
      if (settled || secondStarted || !allowRetry) return
      secondStarted = true
      const prepared = options.rebuild
        ? options.rebuild()
        : Promise.resolve(firstAttempt)
      prepared.then(
        (attempt) => {
          if (settled) return
          const retry = pageSession.Page.captureScreenshot(attempt.params)
          retry.then(
            (result) => {
              if (!settled && result) {
                finish({ result, retried: true, meta: attempt.meta })
              }
            },
            (error) => {
              secondRejected = true
              lastError = error
              checkRejected()
            },
          )
        },
        (error) => {
          secondRejected = true
          lastError = error
          checkRejected()
        },
      )
    }
    const first = pageSession.Page.captureScreenshot(firstAttempt.params)
    first.then(
      (result) => {
        firstPending = false
        if (!settled && result) {
          finish({ result, retried: false, meta: firstAttempt.meta })
        }
      },
      (error) => {
        firstPending = false
        firstRejected = true
        lastError = error
        if (allowRetry) {
          startSecond()
          checkRejected()
        } else {
          finish(undefined, error)
        }
      },
    )
    if (allowRetry) {
      attemptTimer = setTimeout(() => {
        if (!settled && firstPending) startSecond()
      }, attemptMs)
    }
    giveUpTimer = setTimeout(() => {
      if (!settled) finish(undefined, lastError)
    }, attemptMs * CAPTURE_GIVE_UP_FACTOR)
  })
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
  const firstAttempt = await buildAttempt()
  const { result, meta } = await captureScreenshotWithin(
    pageSession,
    firstAttempt,
    { rebuild: buildAttempt },
  )
  const whole = meta.whole

  return {
    data: result.data,
    mimeType: `image/${format}`,
    annotations: [],
    ...(whole && { page: whole.page }),
    ...(whole?.shrunk && { shrunk: whole.shrunk }),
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
    const firstAttempt = await buildAttempt()
    const { result, retried, meta } = await captureScreenshotWithin(
      pageSession,
      firstAttempt,
      {
        // Retrying after navigation would pair the new page's picture with
        // boxes collected from the old page.
        allowRetry: annotations.length === 0,
        rebuild: buildAttempt,
      },
    )
    const whole = meta.whole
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

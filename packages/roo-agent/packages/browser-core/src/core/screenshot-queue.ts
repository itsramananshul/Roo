import type { ProtocolApi } from '@roo/cdp-protocol/protocol-api'

const screenshotCaptureQueues = new WeakMap<ProtocolApi, Promise<void>>()

/** Captures given up on that the browser may still be working on. */
const unansweredCaptures = new WeakMap<ProtocolApi, Promise<void>>()

/**
 * How long a picture may take. A capture that is waiting when the page
 * navigates can be left without an answer; this ends it with a clear error
 * before the CDP request timeout does.
 */
export const screenshotCaptureTiming = { giveUpMs: 40_000 }

export class ScreenshotUnansweredError extends Error {
  constructor() {
    super(
      'The page did not answer the screenshot because it is navigating or not responding. Try again once it has loaded.',
    )
    this.name = 'ScreenshotUnansweredError'
  }
}

/**
 * Runs every capture of a tab alone. Two at the same time would leave the tab
 * at the wrong size, and annotation overlay DOM is page-global while
 * screenshots are in flight.
 */
export async function runExclusiveScreenshotCapture<T>(
  pageSession: ProtocolApi,
  task: () => Promise<T>,
): Promise<T> {
  const previous = screenshotCaptureQueues.get(pageSession) ?? Promise.resolve()
  let releaseCurrent = () => {}
  const current = new Promise<void>((resolve) => {
    releaseCurrent = resolve
  })
  const tail = previous.catch(() => {}).then(() => current)
  screenshotCaptureQueues.set(pageSession, tail)

  await previous.catch(() => {})
  try {
    const unanswered = unansweredCaptures.get(pageSession)
    if (unanswered) await answeredInTime(unanswered)
    return await task()
  } finally {
    releaseCurrent()
    if (screenshotCaptureQueues.get(pageSession) === tail) {
      screenshotCaptureQueues.delete(pageSession)
    }
  }
}

/**
 * One capture, to be used inside runExclusiveScreenshotCapture. When it gets
 * no answer in time, the next capture of the tab waits until it has ended.
 */
export async function captureInTime(
  pageSession: ProtocolApi,
  params: Parameters<ProtocolApi['Page']['captureScreenshot']>[0],
): Promise<Awaited<ReturnType<ProtocolApi['Page']['captureScreenshot']>>> {
  const capture = pageSession.Page.captureScreenshot(params)
  try {
    return await answeredInTime(capture)
  } catch (error) {
    if (error instanceof ScreenshotUnansweredError) {
      const forget = () => {
        unansweredCaptures.delete(pageSession)
      }
      unansweredCaptures.set(pageSession, capture.then(forget, forget))
    }
    throw error
  }
}

async function answeredInTime<T>(answer: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      answer,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new ScreenshotUnansweredError()),
          screenshotCaptureTiming.giveUpMs,
        )
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

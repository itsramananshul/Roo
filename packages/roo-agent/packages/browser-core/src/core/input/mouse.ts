import type { ProtocolApi } from '@roo/cdp-protocol/protocol-api'
import { ensureInputFocus } from './focus'

export type MouseButton = 'left' | 'middle' | 'right'

/** The `buttons` bit of each button while it is held (MouseEvent.buttons). */
export const BUTTON_MASK: Record<MouseButton, number> = {
  left: 1,
  right: 2,
  middle: 4,
}

export async function dispatchClick(
  session: ProtocolApi,
  x: number,
  y: number,
  button: MouseButton,
  clickCount: number,
  modifiers: number,
): Promise<void> {
  await ensureInputFocus(session)
  await session.Input.dispatchMouseEvent({ type: 'mouseMoved', x, y })
  // A real double or triple click is a press for each count: pages that count
  // presses themselves never see a single press marked 2 as a double click.
  // More than three would be only repeated round-trips and no gesture.
  const clicks = Math.min(3, Math.max(1, Math.floor(clickCount) || 1))
  for (let count = 1; count <= clicks; count++) {
    await session.Input.dispatchMouseEvent({
      type: 'mousePressed',
      x,
      y,
      button,
      clickCount: count,
      modifiers,
    })
    await session.Input.dispatchMouseEvent({
      type: 'mouseReleased',
      x,
      y,
      button,
      clickCount: count,
      modifiers,
    })
  }
}

export async function dispatchHover(
  session: ProtocolApi,
  x: number,
  y: number,
  held?: MouseButton,
  modifiers = 0,
): Promise<void> {
  await ensureInputFocus(session)
  await session.Input.dispatchMouseEvent({
    type: 'mouseMoved',
    x,
    y,
    ...(held && { button: held, buttons: BUTTON_MASK[held] }),
    ...(modifiers && { modifiers }),
  })
}

/** How long a scroll waits for the page to draw it. */
export const SCROLL_FRAME_WAIT_MS = 500

/**
 * Waits until the page has drawn twice. Chrome acknowledges the wheel before
 * the page moves, which happens with the next frame. A page that draws
 * nothing (busy, or held by a dialog) is not waited for longer than
 * SCROLL_FRAME_WAIT_MS.
 */
async function nextFrames(session: ProtocolApi): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const drawn = Promise.resolve(
    (session as Partial<ProtocolApi>).Runtime?.evaluate({
      expression:
        'new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => done())))',
      awaitPromise: true,
    }),
  ).catch(() => {})
  await Promise.race([
    drawn,
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, SCROLL_FRAME_WAIT_MS)
    }),
  ]).finally(() => clearTimeout(timer))
}

/** Scrolls at a point; done once the page shows its new position. */
export async function dispatchScroll(
  session: ProtocolApi,
  x: number,
  y: number,
  deltaX: number,
  deltaY: number,
  modifiers = 0,
): Promise<void> {
  await ensureInputFocus(session)
  await session.Input.dispatchMouseEvent({
    type: 'mouseWheel',
    x,
    y,
    deltaX,
    deltaY,
    ...(modifiers && { modifiers }),
  })
  await nextFrames(session)
}

/**
 * Number of intermediate moves in a drag. Blink needs movement with the button
 * held to start a drag at all, and drag libraries need several moves to see a
 * gesture rather than a jump.
 */
const DRAG_STEPS = 12

interface Point {
  x: number
  y: number
}

/** How far the pointer moves to start a drag whose target is still off-screen. */
const DRAG_START_PX = 12

/**
 * Drags from one point to another. When both cannot be on screen at once,
 * `to` is a function: it is called with the button already down and the drag
 * begun, scrolls the target into view and returns where it then is.
 */
export async function dispatchDrag(
  session: ProtocolApi,
  from: Point,
  to: Point | (() => Promise<Point>),
  /** Points to pass through on the way, in order. */
  via: readonly Point[] = [],
  modifiers = 0,
): Promise<Point> {
  await dispatchHover(session, from.x, from.y, undefined, modifiers)
  let start = from
  let end = typeof to === 'function' ? from : to
  const extra = modifiers ? { modifiers } : {}
  try {
    // `buttons: 1` is what makes a move a drag. Without it Blink treats every
    // move as a hover, HTML5 drag-and-drop never starts, and sortable lists
    // never see the gesture (MouseEventManager::HandleMouseDraggedEvent).
    await session.Input.dispatchMouseEvent({
      type: 'mousePressed',
      x: from.x,
      y: from.y,
      button: 'left',
      buttons: 1,
      clickCount: 1,
      ...extra,
    })
    if (typeof to === 'function') {
      start = { x: from.x + DRAG_START_PX, y: from.y }
      for (const x of [from.x + DRAG_START_PX / 2, start.x]) {
        await session.Input.dispatchMouseEvent({
          type: 'mouseMoved',
          x,
          y: from.y,
          button: 'left',
          buttons: 1,
          ...extra,
        })
      }
      end = await to()
    }
    const stops = [start, ...via, end]
    const stepsPerLeg = Math.ceil(DRAG_STEPS / (stops.length - 1))
    for (const [leg, next] of stops.slice(1).entries()) {
      const last = stops[leg] ?? start
      for (let step = 1; step <= stepsPerLeg; step++) {
        const fraction = step / stepsPerLeg
        await session.Input.dispatchMouseEvent({
          type: 'mouseMoved',
          x: last.x + (next.x - last.x) * fraction,
          y: last.y + (next.y - last.y) * fraction,
          button: 'left',
          buttons: 1,
          ...extra,
        })
      }
    }
    // The first move onto a drop target only enters it (dragenter); the page
    // accepts the drop on the next one (dragover). A target the steps reach
    // last would refuse the drop without this.
    await session.Input.dispatchMouseEvent({
      type: 'mouseMoved',
      x: end.x,
      y: end.y,
      button: 'left',
      buttons: 1,
      ...extra,
    })
    await session.Input.dispatchMouseEvent({
      type: 'mouseReleased',
      x: end.x,
      y: end.y,
      button: 'left',
      buttons: 0,
      clickCount: 1,
      ...extra,
    })
    return end
  } catch (error) {
    // A failed drag can leave the button down and a native drag in progress, and
    // until something ends them the page treats every later move as part of the
    // drag. Cancel and release from the same session before rethrowing.
    await session.Input.cancelDragging().catch(() => undefined)
    await session.Input.dispatchMouseEvent({
      type: 'mouseReleased',
      x: end.x,
      y: end.y,
      button: 'left',
      buttons: 0,
      clickCount: 1,
      ...extra,
    }).catch(() => undefined)
    throw error
  }
}

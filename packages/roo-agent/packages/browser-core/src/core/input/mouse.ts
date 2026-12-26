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
  await session.Input.dispatchMouseEvent({
    type: 'mousePressed',
    x,
    y,
    button,
    clickCount,
    modifiers,
  })
  await session.Input.dispatchMouseEvent({
    type: 'mouseReleased',
    x,
    y,
    button,
    clickCount,
    modifiers,
  })
}

export async function dispatchHover(
  session: ProtocolApi,
  x: number,
  y: number,
  held?: MouseButton,
): Promise<void> {
  await ensureInputFocus(session)
  await session.Input.dispatchMouseEvent({
    type: 'mouseMoved',
    x,
    y,
    ...(held && { button: held, buttons: BUTTON_MASK[held] }),
  })
}

export async function dispatchScroll(
  session: ProtocolApi,
  x: number,
  y: number,
  deltaX: number,
  deltaY: number,
): Promise<void> {
  await ensureInputFocus(session)
  await session.Input.dispatchMouseEvent({
    type: 'mouseWheel',
    x,
    y,
    deltaX,
    deltaY,
  })
}

/**
 * Number of intermediate moves in a drag. Blink needs movement with the button
 * held to start a drag at all, and drag libraries need several moves to see a
 * gesture rather than a jump.
 */
const DRAG_STEPS = 12

export async function dispatchDrag(
  session: ProtocolApi,
  from: { x: number; y: number },
  to: { x: number; y: number },
  /** Points to pass through on the way, in order. */
  via: readonly { x: number; y: number }[] = [],
): Promise<void> {
  const stops = [from, ...via, to]
  const stepsPerLeg = Math.ceil(DRAG_STEPS / (stops.length - 1))
  await dispatchHover(session, from.x, from.y)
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
    })
    for (const [leg, end] of stops.slice(1).entries()) {
      const start = stops[leg] ?? from
      for (let step = 1; step <= stepsPerLeg; step++) {
        const fraction = step / stepsPerLeg
        await session.Input.dispatchMouseEvent({
          type: 'mouseMoved',
          x: start.x + (end.x - start.x) * fraction,
          y: start.y + (end.y - start.y) * fraction,
          button: 'left',
          buttons: 1,
        })
      }
    }
    await session.Input.dispatchMouseEvent({
      type: 'mouseReleased',
      x: to.x,
      y: to.y,
      button: 'left',
      buttons: 0,
      clickCount: 1,
    })
  } catch (error) {
    // A failed drag can leave the button down and a native drag in progress, and
    // until something ends them the page treats every later move as part of the
    // drag. Cancel and release from the same session before rethrowing.
    await session.Input.cancelDragging().catch(() => undefined)
    await session.Input.dispatchMouseEvent({
      type: 'mouseReleased',
      x: to.x,
      y: to.y,
      button: 'left',
      buttons: 0,
      clickCount: 1,
    }).catch(() => undefined)
    throw error
  }
}

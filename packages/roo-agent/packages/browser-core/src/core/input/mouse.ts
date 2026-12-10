import type { ProtocolApi } from '@roo/cdp-protocol/protocol-api'
import { ensureInputFocus } from './focus'

export type MouseButton = 'left' | 'middle' | 'right'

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
): Promise<void> {
  await ensureInputFocus(session)
  await session.Input.dispatchMouseEvent({ type: 'mouseMoved', x, y })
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
): Promise<void> {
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
    for (let step = 1; step <= DRAG_STEPS; step++) {
      const fraction = step / DRAG_STEPS
      await session.Input.dispatchMouseEvent({
        type: 'mouseMoved',
        x: from.x + (to.x - from.x) * fraction,
        y: from.y + (to.y - from.y) * fraction,
        button: 'left',
        buttons: 1,
      })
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

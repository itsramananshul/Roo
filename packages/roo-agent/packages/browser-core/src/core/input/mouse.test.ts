import { describe, expect, it } from 'bun:test'
import type { ProtocolApi } from '@roo/cdp-protocol/protocol-api'
import { dispatchClick, dispatchDrag, dispatchScroll } from './mouse'

interface MouseEvent {
  type: string
  x?: number
  y?: number
  button?: string
  buttons?: number
  clickCount?: number
}

function fakeSession(
  events: MouseEvent[],
  options: { failMovesAfterPress?: boolean } = {},
) {
  let pressed = false
  return {
    Input: {
      dispatchMouseEvent: async (event: MouseEvent) => {
        if (event.type === 'mousePressed') pressed = true
        if (
          options.failMovesAfterPress &&
          pressed &&
          event.type === 'mouseMoved'
        ) {
          throw new Error('move failed')
        }
        events.push(event)
      },
      cancelDragging: async () => {
        events.push({ type: 'cancelDragging' })
      },
    },
  } as unknown as ProtocolApi
}

describe('dispatchClick', () => {
  it('sends a press and release for each click of a double click', async () => {
    const events: MouseEvent[] = []
    const session = fakeSession(events)
    await dispatchClick(session, 10, 20, 'left', 2, 0)
    expect(
      events
        .filter((event) => event.type !== 'mouseMoved')
        .map((event) => [event.type, event.clickCount]),
    ).toEqual([
      ['mousePressed', 1],
      ['mouseReleased', 1],
      ['mousePressed', 2],
      ['mouseReleased', 2],
    ])
  })

  it('clamps a large click count to a triple click', async () => {
    const events: MouseEvent[] = []
    await dispatchClick(fakeSession(events), 10, 20, 'left', 10_000, 0)
    expect(events.filter((event) => event.type === 'mousePressed').length).toBe(
      3,
    )
  })

  it('sends one click for a single click', async () => {
    const events: MouseEvent[] = []
    await dispatchClick(fakeSession(events), 10, 20, 'left', 1, 0)
    expect(events.map((event) => event.type)).toEqual([
      'mouseMoved',
      'mousePressed',
      'mouseReleased',
    ])
  })
})

describe('dispatchDrag', () => {
  it('holds the left button on every move so Blink starts a drag', async () => {
    const events: MouseEvent[] = []
    await dispatchDrag(
      fakeSession(events),
      { x: 10, y: 20 },
      { x: 210, y: 120 },
    )

    const moves = events.filter((event) => event.type === 'mouseMoved')
    expect(moves.length).toBeGreaterThan(1)
    // A move without `buttons: 1` is a hover, not part of a drag.
    for (const move of moves.slice(1)) expect(move.buttons).toBe(1)

    const press = events.find((event) => event.type === 'mousePressed')
    expect(press?.buttons).toBe(1)

    const release = events.find((event) => event.type === 'mouseReleased')
    expect(release).toMatchObject({
      x: 210,
      y: 120,
      button: 'left',
      buttons: 0,
    })
  })

  it('moves through intermediate points instead of jumping', async () => {
    const events: MouseEvent[] = []
    await dispatchDrag(fakeSession(events), { x: 0, y: 0 }, { x: 100, y: 50 })

    const moves = events.filter((event) => event.type === 'mouseMoved')
    const xs = moves.map((event) => event.x)
    expect(xs[0]).toBe(0)
    expect(xs[xs.length - 1]).toBe(100)
    // Every step moves; only the last point, on the target, is sent twice.
    expect(xs[xs.length - 2]).toBe(100)
    expect(new Set(xs).size).toBe(moves.length - 1)
  })

  it('cancels the drag and releases the button when a move fails', async () => {
    const events: MouseEvent[] = []
    await expect(
      dispatchDrag(
        fakeSession(events, { failMovesAfterPress: true }),
        { x: 1, y: 1 },
        {
          x: 2,
          y: 2,
        },
      ),
    ).rejects.toThrow('move failed')

    expect(events.some((event) => event.type === 'cancelDragging')).toBe(true)
    expect(
      events.filter((event) => event.type === 'mouseReleased'),
    ).toHaveLength(1)
  })
})

describe('dispatchScroll', () => {
  /** Like Chrome: the wheel is acknowledged at once, the page moves later. */
  function scrollingPage(evaluate: (moved: () => void) => Promise<unknown>) {
    const page = { y: 0 }
    let wheel = 0
    const session = {
      Input: {
        dispatchMouseEvent: async (event: { deltaY: number }) => {
          wheel = event.deltaY
        },
      },
      Runtime: {
        evaluate: () =>
          evaluate(() => {
            page.y += wheel
          }),
      },
    } as unknown as ProtocolApi
    return { page, session }
  }

  it('returns once the page has moved', async () => {
    const { page, session } = scrollingPage(async (moved) => {
      await Bun.sleep(5)
      moved()
    })
    await dispatchScroll(session, 10, 10, 0, 300)
    expect(page.y).toBe(300)
  })

  it('does not hang on a page that draws nothing', async () => {
    const { session } = scrollingPage(() => new Promise(() => {}))
    await dispatchScroll(session, 10, 10, 0, 300)
  })
})

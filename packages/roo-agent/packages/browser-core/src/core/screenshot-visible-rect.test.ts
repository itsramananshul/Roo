import { describe, expect, test } from 'bun:test'
import {
  VISIBLE_RECT_FN,
  VISIBLE_RECT_WITH_POINT_FN,
} from './screenshot-visible-rect'

const PLAIN = {
  position: 'static',
  display: 'block',
  overflowX: 'visible',
  overflowY: 'visible',
  transform: 'none',
  translate: 'none',
  scale: 'none',
  rotate: 'none',
  perspective: 'none',
  filter: 'none',
  backdropFilter: 'none',
  contain: 'none',
  willChange: 'auto',
}
type Style = Partial<typeof PLAIN>
type Box = [left: number, top: number, width: number, height: number]

const SCROLLS: Style = { overflowX: 'auto', overflowY: 'auto' }
const PAGE: Box = [0, 0, 800, 3000]

/** A stand-in page: boxes from the outermost (body) to the element itself. */
function visibleRect(
  chain: Array<{ box: Box; style?: Style; border?: number; open?: boolean }>,
  inner = false,
) {
  const documentElement = { style: PLAIN }
  const ownerDocument: Record<string, unknown> = {
    documentElement,
    defaultView: {
      getComputedStyle: (el: { style: typeof PLAIN }) => el.style,
    },
  }
  let el: Record<string, unknown> = documentElement
  chain.forEach(({ box, style, border = 0, open }, index) => {
    const [left, top, width, height] = box
    el = {
      ownerDocument,
      parentElement: el,
      style: { ...PLAIN, ...style },
      matches: () => open === true,
      getRootNode: () => ownerDocument,
      getBoundingClientRect: () => ({
        left,
        top,
        width,
        height,
        right: left + width,
        bottom: top + height,
      }),
      offsetWidth: width,
      offsetHeight: height,
      clientLeft: border,
      clientTop: border,
      clientWidth: width - 2 * border,
      clientHeight: height - 2 * border,
    }
    if (index === 0) ownerDocument.body = el
  })
  return new Function(`return ${VISIBLE_RECT_FN}`)().call(el, inner)
}

describe('the visible part of an element', () => {
  const list = { box: [8, 50, 302, 132] as Box, style: SCROLLS, border: 1 }

  test('is nothing for a row scrolled out of its list', () => {
    expect(
      visibleRect([{ box: PAGE }, list, { box: [9, 280, 60, 30] }]),
    ).toBeNull()
  })

  test('ends where the list cuts the row off', () => {
    expect(
      visibleRect([{ box: PAGE }, list, { box: [9, 170, 60, 30] }]),
    ).toEqual({ x: 9, y: 170, width: 60, height: 11 })
  })

  test('is the whole element when only the window scrolls', () => {
    const below: Box = [9, 2000, 60, 30]
    expect(
      visibleRect([
        { box: [0, 0, 800, 600], style: SCROLLS },
        { box: PAGE },
        { box: below },
      ]),
    ).toEqual({ x: 9, y: 2000, width: 60, height: 30 })
  })

  test('is not cut off by a list the element is placed outside of', () => {
    const menu: Box = [9, 300, 60, 30]
    const whole = { x: 9, y: 300, width: 60, height: 30 }
    for (const position of ['fixed', 'absolute']) {
      expect(
        visibleRect([{ box: PAGE }, list, { box: menu, style: { position } }]),
      ).toEqual(whole)
    }
    expect(
      visibleRect([{ box: PAGE }, list, { box: menu, open: true }]),
    ).toEqual(whole)
  })

  test('is the area inside the border for a frame', () => {
    expect(
      visibleRect([{ box: PAGE }, { box: [8, 50, 302, 132], border: 1 }], true),
    ).toEqual({ x: 9, y: 51, width: 300, height: 130 })
  })

  test('is nothing when another element on top receives the click', () => {
    const make = (top: string) => {
      const cover = { name: 'cover' }
      const child = { name: 'child' }
      const document = {
        documentElement: { style: PLAIN },
        body: { style: PLAIN },
        defaultView: {
          innerWidth: 800,
          innerHeight: 600,
          getComputedStyle: (el: { style: typeof PLAIN }) => el.style,
        },
        elementFromPoint: (): unknown => (top === 'cover' ? cover : element),
      }
      const element: Record<string, unknown> = {
        ownerDocument: document,
        parentElement: null,
        style: PLAIN,
        matches: () => false,
        getRootNode: () => ({}),
        getBoundingClientRect: () => ({
          left: 10,
          top: 100,
          width: 100,
          height: 30,
          right: 110,
          bottom: 130,
        }),
        getClientRects: () => [{ left: 10, top: 100, right: 110, bottom: 130 }],
        contains: (node: unknown) => node === element || node === child,
      }
      return { element, cover, child, document }
    }
    const visible = new Function(`return ${VISIBLE_RECT_WITH_POINT_FN}`)()
    const covered = make('cover')
    expect(visible.call(covered.element)).toBeNull()
    const onTop = make('self')
    expect(visible.call(onTop.element)).toEqual({
      x: 10,
      y: 100,
      width: 100,
      height: 30,
    })
    const inside = make('child')
    inside.document.elementFromPoint = () => inside.child
    expect(visible.call(inside.element)).toEqual({
      x: 10,
      y: 100,
      width: 100,
      height: 30,
    })
    const passive = make('cover')
    passive.element.style = { ...PLAIN, pointerEvents: 'none' }
    expect(visible.call(passive.element)).toEqual({
      x: 10,
      y: 100,
      width: 100,
      height: 30,
    })
  })

  test('keeps an open shadow host with a visible box', () => {
    const inner = {
      getRootNode: () => ({ host: element }),
    }
    const document = {
      documentElement: { style: PLAIN },
      body: { style: PLAIN },
      defaultView: {
        innerWidth: 800,
        innerHeight: 600,
        getComputedStyle: (el: { style: typeof PLAIN }) => el.style,
      },
      elementFromPoint: (): unknown => element,
    }
    const element: Record<string, unknown> = {
      ownerDocument: document,
      parentElement: null,
      style: PLAIN,
      matches: () => false,
      getRootNode: () => ({}),
      shadowRoot: { elementFromPoint: () => inner },
      getBoundingClientRect: () => ({
        left: 10,
        top: 100,
        width: 100,
        height: 30,
        right: 110,
        bottom: 130,
      }),
      getClientRects: () => [{ left: 10, top: 100, right: 110, bottom: 130 }],
      contains: () => false,
    }
    const visible = new Function(`return ${VISIBLE_RECT_WITH_POINT_FN}`)()
    expect(visible.call(element)).toEqual({
      x: 10,
      y: 100,
      width: 100,
      height: 30,
    })
  })

  test('has a point on the first line of a wrapped inline element', () => {
    const element = {
      ownerDocument: {
        documentElement: { style: PLAIN },
        body: { style: PLAIN },
        defaultView: {
          getComputedStyle: (el: { style: typeof PLAIN }) => el.style,
        },
      },
      parentElement: null,
      style: PLAIN,
      matches: () => false,
      getRootNode: () => ({}),
      getBoundingClientRect: () => ({
        left: 10,
        top: 100,
        width: 282,
        height: 36,
        right: 292,
        bottom: 136,
      }),
      getClientRects: () => [
        { left: 10, top: 100, right: 150, bottom: 118 },
        { left: 10, top: 118, right: 292, bottom: 136 },
      ],
    }
    const rect = new Function(`return ${VISIBLE_RECT_WITH_POINT_FN}`)().call(
      element,
    )
    expect(rect).toEqual({
      x: 10,
      y: 100,
      width: 282,
      height: 36,
      point: { x: 80, y: 109 },
    })
  })
})

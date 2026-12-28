import { describe, expect, it } from 'bun:test'
import type { ProtocolApi } from '@roo/cdp-protocol/protocol-api'
import { getClickPoint, pointOnScreen } from './geometry'

const rect = (left: number, top: number, width: number, height: number) => ({
  left,
  top,
  width,
  height,
  right: left + width,
  bottom: top + height,
})

/**
 * A list in a same-process iframe that is 400x300 inside, drawn at `scale`
 * with its corner at (500, 200) of a 1000x800 window. As in the browser, page
 * functions run in the list's own frame, while quads count from the window.
 */
function listInFrame(options: {
  list: ReturnType<typeof rect>
  scale?: number
  crossOrigin?: boolean
}) {
  const { list, scale = 1 } = options
  const topWindow = { innerWidth: 1000, innerHeight: 800, frameElement: null }
  const frame = {
    getBoundingClientRect: () => rect(500, 200, 400 * scale, 300 * scale),
    offsetWidth: 400,
    offsetHeight: 300,
    clientLeft: 0,
    clientTop: 0,
    ownerDocument: { defaultView: topWindow },
  }
  const frameWindow = {
    innerWidth: 400,
    innerHeight: 300,
    frameElement: options.crossOrigin ? null : frame,
  }
  const documentElement = {}
  const element = {
    getBoundingClientRect: () => list,
    parentElement: documentElement,
    ownerDocument: { defaultView: frameWindow, documentElement },
  }
  const left = 500 + list.left * scale
  const right = 500 + list.right * scale
  const top = 200 + list.top * scale
  const bottom = 200 + list.bottom * scale
  return {
    DOM: {
      scrollIntoViewIfNeeded: async () => ({}),
      getContentQuads: async () => ({
        quads: [[left, top, right, top, right, bottom, left, bottom]],
      }),
      resolveNode: async () => ({ object: { objectId: 'list' } }),
    },
    Page: {
      getLayoutMetrics: async () => ({
        cssLayoutViewport: { clientWidth: 1000, clientHeight: 800 },
      }),
    },
    Runtime: {
      callFunctionOn: async (params: { functionDeclaration: string }) => {
        const run = new Function(
          'window',
          'document',
          'getComputedStyle',
          `return (${params.functionDeclaration}).call(this)`,
        )
        const value = run.call(
          element,
          frameWindow,
          element.ownerDocument,
          () => ({ overflowX: 'visible', overflowY: 'visible' }),
        )
        return { result: { value } }
      },
    },
  } as unknown as ProtocolApi
}

describe('an element inside a frame', () => {
  it('is scrolled where the frame shows it', async () => {
    const session = listInFrame({ list: rect(0, 0, 400, 200) })
    expect(await pointOnScreen(session, 7)).toEqual({ x: 700, y: 300 })
  })

  it('is clicked inside the frame when it is much longer than the frame', async () => {
    const session = listInFrame({ list: rect(0, 0, 400, 5000) })
    expect(await getClickPoint(session, 7)).toEqual({ x: 700, y: 350 })
  })

  it('is found in a scaled frame', async () => {
    const session = listInFrame({ list: rect(0, 0, 400, 5000), scale: 0.5 })
    expect(await getClickPoint(session, 7)).toEqual({ x: 600, y: 275 })
  })

  it('is found in a frame of another origin in the same process', async () => {
    const session = listInFrame({
      list: rect(0, 0, 400, 5000),
      crossOrigin: true,
    })
    expect(await getClickPoint(session, 7)).toEqual({ x: 700, y: 350 })
  })

  it('leaves out the part of the frame below the window', async () => {
    const session = listInFrame({ list: rect(0, 0, 400, 5000), scale: 3 })
    expect(await getClickPoint(session, 7)).toEqual({ x: 750, y: 500 })
  })
})

import { describe, expect, it } from 'bun:test'
import type { BrowserSession } from '@browseros/browser-core/core/session'
import { executeTool } from './framework'
import { screenshot } from './screenshot'

function fakeBrowser() {
  const captures: unknown[] = []
  const browser = {
    screenshot: async (_page: number, options: { format?: string }) => {
      captures.push(options)
      return {
        data: 'aGVsbG8=',
        mimeType: `image/${options.format}`,
        annotations: [],
      }
    },
    pages: {
      getSession: async () => ({
        session: {
          Page: {
            getLayoutMetrics: async () => ({
              cssLayoutViewport: {
                pageX: 0,
                pageY: 300,
                clientWidth: 1000,
                clientHeight: 800,
              },
              layoutViewport: {
                pageX: 0,
                pageY: 300,
                clientWidth: 1000,
                clientHeight: 800,
              },
            }),
          },
        },
      }),
      getInfo: () => undefined,
    },
  } as unknown as BrowserSession
  return { browser, captures }
}

describe('screenshot region zoom', () => {
  it('clips a viewport region in document coordinates at 2x by default', async () => {
    const { browser, captures } = fakeBrowser()
    const result = await executeTool(
      screenshot,
      { page: 1, region: { x: 100, y: 50, width: 200, height: 100 } },
      { session: browser },
    )
    expect(result.isError).toBeFalsy()
    expect(captures[0]).toMatchObject({
      fullPage: false,
      clip: { x: 100, y: 350, width: 200, height: 100, scale: 2 },
    })
    expect(result.structuredContent).toEqual({
      page: 1,
      format: 'jpeg',
      bytes: 5,
      region: { x: 100, y: 50, width: 200, height: 100, scale: 2 },
    })
  })

  it('clamps the region to the viewport', async () => {
    const { browser, captures } = fakeBrowser()
    await executeTool(
      screenshot,
      { page: 1, region: { x: 900, y: 0, width: 400, height: 800, scale: 4 } },
      { session: browser },
    )
    // Clamped to the 100 px left in the viewport; 800 px * 4 stays within 4096.
    expect(captures[0]).toMatchObject({
      clip: { x: 900, y: 300, width: 100, height: 800, scale: 4 },
    })
  })

  it('rejects regions outside the viewport and invalid combinations', async () => {
    const { browser } = fakeBrowser()
    const outside = await executeTool(
      screenshot,
      { page: 1, region: { x: 2000, y: 0, width: 10, height: 10 } },
      { session: browser },
    )
    expect(outside.isError).toBe(true)
    const combined = await executeTool(
      screenshot,
      {
        page: 1,
        fullPage: true,
        region: { x: 0, y: 0, width: 10, height: 10 },
      },
      { session: browser },
    )
    expect(combined.isError).toBe(true)
    const unknown = await executeTool(
      screenshot,
      { page: 1, region: { x: 0, y: 0, width: 10, height: 10, zoom: 2 } },
      { session: browser },
    )
    expect(unknown.isError).toBe(true)
  })

  it('keeps the plain screenshot contract unchanged', async () => {
    const { browser } = fakeBrowser()
    const result = await executeTool(
      screenshot,
      { page: 1 },
      { session: browser },
    )
    expect(result.structuredContent).toEqual({
      page: 1,
      format: 'jpeg',
      bytes: 5,
    })
  })
})

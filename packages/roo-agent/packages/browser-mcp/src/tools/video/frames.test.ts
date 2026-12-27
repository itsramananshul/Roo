import { describe, expect, it } from 'bun:test'
import type { ProtocolApi } from '@roo/cdp-protocol/protocol-api'
import { Jimp } from 'jimp'
import { FrameGrabber } from './frames'
import { grabFrameExpression } from './page-scripts'

describe('frames taken from the screen', () => {
  for (const zoom of [undefined, 1.25]) {
    it(`show the video with the page at ${zoom ?? 1}x`, async () => {
      const clips: unknown[] = []
      const jpeg = await new Jimp({ width: 8, height: 4 }).getBuffer(
        'image/jpeg',
      )
      const session = {
        Page: {
          getLayoutMetrics: async () => ({ cssVisualViewport: { zoom } }),
          captureScreenshot: async ({ clip }: { clip: unknown }) => {
            clips.push(clip)
            return { data: jpeg.toString('base64') }
          },
        },
        Runtime: {
          evaluate: async ({ expression }: { expression: string }) => ({
            result: {
              value: expression.includes('viewportWidth')
                ? {
                    x: 40,
                    y: 20,
                    width: 400,
                    height: 200,
                    scrollX: 0,
                    scrollY: 100,
                    viewportWidth: 1000,
                    viewportHeight: 700,
                  }
                : { time: 3 },
            },
          }),
        },
      } as unknown as ProtocolApi
      const grabber = new FrameGrabber(session, 0, [])
      grabber.screen = true
      await grabber.grab(3, true)
      const by = zoom ?? 1
      expect(clips).toEqual([
        {
          x: 40 * by,
          y: 120 * by,
          width: 400 * by,
          height: 200 * by,
          scale: 1,
        },
      ])
    })
  }
})

describe('frames that did not load', () => {
  it('does not return an old picture as the requested time', async () => {
    const session = {
      Runtime: {
        evaluate: async () => ({
          result: { value: { time: 9, seeked: false } },
        }),
      },
    } as unknown as ProtocolApi
    const grabber = new FrameGrabber(session, 0, [])
    await expect(grabber.grab(9, true)).rejects.toThrow('did not reach 00:09')
    expect(
      grabFrameExpression({
        index: 0,
        time: 9,
        image: true,
        maxEdge: 1280,
        quality: 0.85,
      }),
    ).toContain('if (!seeked)')
  })
})

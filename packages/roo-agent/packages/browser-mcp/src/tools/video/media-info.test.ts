import { describe, expect, it } from 'bun:test'
import { parseHTML } from 'linkedom'
import { mediaInfoExpression } from './page-scripts'

describe('media info source address', () => {
  it('keeps a long signed media address in full', async () => {
    const src = `https://videos.example/signed?sig=${'a'.repeat(600)}&end=1`
    const { document } = parseHTML(
      '<!doctype html><html><body><video></video></body></html>',
    )
    const video = document.querySelector('video') as unknown as Record<
      string,
      unknown
    >
    Object.assign(video, {
      currentSrc: src,
      src,
      srcObject: null,
      textTracks: [],
      readyState: 4,
      networkState: 1,
      duration: 12,
      currentTime: 0,
      paused: true,
      ended: false,
      muted: false,
      playbackRate: 1,
      videoWidth: 640,
      videoHeight: 360,
      getBoundingClientRect: () => ({
        left: 0,
        top: 0,
        width: 640,
        height: 360,
      }),
    })
    const info = await new Function(
      'document',
      'location',
      'innerWidth',
      'innerHeight',
      'scrollX',
      'scrollY',
      'devicePixelRatio',
      `return ${mediaInfoExpression()}`,
    )(document, { href: 'https://videos.example/watch' }, 1280, 720, 0, 0, 1)
    expect(info.media[0].src).toBe(src)
  })
})

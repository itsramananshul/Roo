import { describe, expect, it } from 'bun:test'
import { parseHTML } from 'linkedom'
import { mediaInfoExpression } from './page-scripts'

async function mediaInfo(src: string) {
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
  return info.media[0].src as string
}

describe('media info source address', () => {
  it('keeps a long signed media address in full', async () => {
    const src = `https://videos.example/signed?sig=${'a'.repeat(600)}&end=1`
    expect(await mediaInfo(src)).toBe(src)
  })

  it('shortens a large inline data address before it leaves the page', async () => {
    const src = `data:video/webm;base64,${'A'.repeat(600)}`
    const short = await mediaInfo(src)
    expect(short.length).toBeLessThanOrEqual(41)
    expect(short.startsWith('data:video/webm;base64,')).toBe(true)
    expect(short.endsWith('…')).toBe(true)
  })
})

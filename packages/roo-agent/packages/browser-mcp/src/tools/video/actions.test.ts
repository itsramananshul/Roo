import { afterEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { BrowserSession } from '@roo/browser-core/core/session'
import type { ProtocolApi } from '@roo/cdp-protocol/protocol-api'
import { Jimp } from 'jimp'
import { startCallBudget } from '../call-budget'
import type { ToolContext } from '../framework'
import { textResult } from './actions'
import { clearVideoCaches, type VideoCall } from './call'
import type { MediaItem } from './media'
import { setScreenTextRecognizer } from './native'

const ITEM: MediaItem = {
  index: 0,
  tag: 'video',
  title: '',
  src: 'blob:x',
  source: 'mse',
  drm: false,
  duration: 4,
  currentTime: 0,
  paused: true,
  ended: false,
  muted: false,
  playbackRate: 1,
  readyState: 4,
  networkState: 1,
  videoWidth: 4,
  videoHeight: 4,
  rect: { x: 0, y: 0, width: 4, height: 4 },
  tracks: [],
}

describe('screen text language cache', () => {
  const dir = mkdtempSync(join(tmpdir(), 'video-actions-test-'))
  const rooDir = process.env.ROO_DIR
  afterEach(() => {
    setScreenTextRecognizer(undefined)
    clearVideoCaches()
    process.env.ROO_DIR = rooDir
    if (rooDir === undefined) delete process.env.ROO_DIR
    rmSync(dir, { recursive: true, force: true })
  })

  it('reads the slides again when the language changes', async () => {
    process.env.ROO_DIR = dir
    const jpeg = await new Jimp({ width: 4, height: 4 }).getBuffer('image/jpeg')
    const encoded = Buffer.from(jpeg).toString('base64')
    const session = {
      Runtime: {
        evaluate: async ({ expression }: { expression: string }) => {
          if (expression.includes('out.signature')) {
            return {
              result: {
                value: {
                  time: 0,
                  seeked: true,
                  signature: new Array(144).fill(128),
                  jpeg: encoded,
                  width: 4,
                  height: 4,
                },
              },
            }
          }
          if (expression.includes('state.playbackRate')) {
            return { result: { value: { resumed: true } } }
          }
          if (expression.includes('playbackRate')) {
            return {
              result: {
                value: {
                  currentTime: 0,
                  paused: true,
                  muted: false,
                  playbackRate: 1,
                },
              },
            }
          }
          return { result: { value: true } }
        },
      },
    } as unknown as ProtocolApi
    const languages: (string[] | undefined)[] = []
    setScreenTextRecognizer(async ({ images, languages: wanted }) => {
      languages.push(wanted)
      const text = wanted?.includes('ja') ? '日本語のスライド' : 'garbl3d t3xt'
      return {
        engine: 'test-ocr',
        images: images.map((image) => ({
          image,
          width: 4,
          height: 4,
          lines: [
            {
              text,
              confidence: 0.9,
              box: { x: 0, y: 0, width: 1, height: 1 },
            },
          ],
        })),
      }
    })
    const ctx: ToolContext = { session: {} as BrowserSession }
    const call = {
      ctx,
      session,
      page: { url: 'https://example.com/watch', title: 'Deck' },
      target: { kind: 'media', index: 0, item: ITEM },
      args: {
        action: 'text',
        page: 1,
        source: 'auto',
        speed: 1,
        maxChars: 4000,
      },
      notes: [],
      budget: startCallBudget(ctx),
    } as unknown as VideoCall
    const first = await textResult(call)
    const firstText = first.content
      .map((block) => (block.type === 'text' ? block.text : ''))
      .join('\n')
    expect(firstText).toContain('garbl3d t3xt')
    call.args.language = 'ja'
    const second = await textResult(call)
    const secondText = second.content
      .map((block) => (block.type === 'text' ? block.text : ''))
      .join('\n')
    expect(secondText).toContain('日本語のスライド')
    expect(secondText).not.toContain('garbl3d t3xt')
    expect(secondText).not.toContain('Reused the slide scan')
    expect(languages).toHaveLength(2)
    expect(languages[1]).toEqual(['ja'])
  })
})

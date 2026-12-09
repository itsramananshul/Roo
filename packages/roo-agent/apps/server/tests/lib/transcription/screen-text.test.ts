/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { afterEach, describe, expect, it } from 'bun:test'
import {
  screenTextRecognizer,
  setScreenTextRecognizer,
} from '@roo/browser-mcp/tools/video/native'
import type {
  HelperLine,
  HelperRunner,
} from '../../../src/lib/transcription/local-transcription'
import {
  installScreenTextRecognizer,
  parseScreenTextLine,
  ScreenTextService,
} from '../../../src/lib/transcription/screen-text'

/** A fake roo-ocr: one line of "TEXT <image>" per image, after `--`. */
function fakeOcr(options: { skip?: string; exitCode?: number } = {}) {
  const runs: string[][] = []
  const runner: HelperRunner = async (_binary, args, run) => {
    runs.push(args)
    const images = args.slice(args.indexOf('--') + 1)
    for (const image of images) {
      if (image === options.skip) continue
      run?.onLine?.({
        image,
        width: 1280,
        height: 720,
        lines: [
          {
            text: `TEXT ${image}`,
            confidence: 0.98,
            box: { x: 0.1, y: 0.2, width: 0.5, height: 0.05 },
          },
        ],
      })
    }
    const done: HelperLine = { done: true, images: images.length }
    run?.onLine?.(done)
    return { exitCode: options.exitCode ?? 0, result: done, stdout: '' }
  }
  return { runner, runs }
}

describe('parseScreenTextLine', () => {
  it('keeps recognized lines with clamped boxes', () => {
    expect(
      parseScreenTextLine({
        image: '/f/1.jpg',
        width: 640,
        height: 360,
        lines: [
          {
            text: 'Gradient descent',
            confidence: 1.2,
            box: { x: -0.01, y: 0.5, width: 0.4, height: 0.1 },
          },
          { text: '   ', confidence: 0.9, box: {} },
          { confidence: 0.9 },
          'junk',
        ],
      }),
    ).toEqual({
      image: '/f/1.jpg',
      width: 640,
      height: 360,
      lines: [
        {
          text: 'Gradient descent',
          confidence: 1,
          box: { x: 0, y: 0.5, width: 0.4, height: 0.1 },
        },
      ],
    })
  })

  it('passes per-image errors and ignores other lines', () => {
    expect(
      parseScreenTextLine({ image: '/f/2.jpg', error: 'unreadable image' }),
    ).toEqual({ image: '/f/2.jpg', lines: [], error: 'unreadable image' })
    expect(parseScreenTextLine({ done: true, images: 3 })).toBeUndefined()
  })
})

describe('ScreenTextService', () => {
  afterEach(() => setScreenTextRecognizer(undefined))

  it('reads images in batches, in the order asked', async () => {
    const { runner, runs } = fakeOcr({ skip: '/f/7.jpg' })
    const service = new ScreenTextService({
      platform: 'darwin',
      helperPath: '/res/bin/roo-ocr',
      runHelper: runner,
    })
    const images = Array.from({ length: 30 }, (_, i) => `/f/${i}.jpg`)
    const result = await service.recognize({
      images,
      languages: ['en-US', 'bad;tag', 'fr'],
    })
    expect(runs).toHaveLength(2)
    expect(runs[0]?.slice(0, 3)).toEqual(['--languages', 'en-US,fr', '--'])
    expect(runs[0]?.length).toBe(3 + 24)
    expect(runs[1]?.length).toBe(3 + 6)
    expect(result.engine).toBe('apple-vision')
    expect(result.images.map((image) => image.image)).toEqual(images)
    expect(result.images[3]?.lines[0]?.text).toBe('TEXT /f/3.jpg')
    expect(result.images[7]).toMatchObject({
      lines: [],
      error: expect.any(String),
    })
  })

  it('fails when the helper answers nothing', async () => {
    const service = new ScreenTextService({
      platform: 'darwin',
      helperPath: '/res/bin/roo-ocr',
      runHelper: async () => ({
        exitCode: 2,
        result: { error: 'Vision is not available' },
        stdout: '',
      }),
    })
    await expect(service.recognize({ images: ['/f/1.jpg'] })).rejects.toThrow(
      'Vision is not available',
    )
  })

  it('is unavailable off macOS or without the helper', async () => {
    const linux = new ScreenTextService({
      platform: 'linux',
      helperPath: '/res/bin/roo-ocr',
    })
    expect(linux.available()).toBe(false)
    await expect(linux.recognize({ images: ['/a.jpg'] })).rejects.toThrow(
      'isn’t available on this OS',
    )
    const missing = new ScreenTextService({
      platform: 'darwin',
      helperPath: null,
    })
    expect(missing.available()).toBe(false)
    await expect(missing.recognize({ images: ['/a.jpg'] })).rejects.toThrow(
      'roo-ocr',
    )
  })

  it('installs into the browser tools only when it can run', async () => {
    const { runner } = fakeOcr()
    installScreenTextRecognizer(
      new ScreenTextService({
        platform: 'darwin',
        helperPath: '/res/bin/roo-ocr',
        runHelper: runner,
      }),
    )
    const recognize = screenTextRecognizer()
    expect(recognize).toBeDefined()
    const result = await recognize?.({ images: ['/f/1.jpg'] })
    expect(result?.images[0]?.lines[0]?.text).toBe('TEXT /f/1.jpg')
    installScreenTextRecognizer(
      new ScreenTextService({ platform: 'darwin', helperPath: null }),
    )
    expect(screenTextRecognizer()).toBeUndefined()
  })

  it('warms Vision up once, niced, and never throws', async () => {
    const runs: { binary: string; args: string[] }[] = []
    const service = new ScreenTextService({
      platform: 'darwin',
      helperPath: '/res/bin/roo-ocr',
      runHelper: async (binary, args) => {
        runs.push({ binary, args })
        throw new Error('helper crashed')
      },
    })
    await service.warmUp()
    await service.warmUp()
    expect(runs).toEqual([
      {
        binary: '/usr/bin/nice',
        args: ['-n', '15', '/res/bin/roo-ocr', '--warm-up'],
      },
    ])
    const missing = new ScreenTextService({
      platform: 'darwin',
      helperPath: null,
      runHelper: async () => {
        throw new Error('must not run')
      },
    })
    await missing.warmUp()
  })
})

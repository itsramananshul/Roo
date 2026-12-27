import { afterEach, describe, expect, it } from 'bun:test'
import type { BrowserSession } from '@roo/browser-core/core/session'
import { executeTool } from './framework'
import { video } from './video'
import {
  encodeWav,
  pcmTimeline,
  segmentPcm,
  setVideoSpeechTranscriber,
} from './video/audio'
import { clearVideoCaches } from './video/call'
import {
  clipLines,
  clock,
  formatTranscript,
  looksLikeCaptionFile,
  mergeLines,
  normalizeCues,
  parseCaptionFile,
} from './video/captions'
import {
  isBlackSignature,
  planFrameTimes,
  sceneCandidateTimes,
  signatureDistance,
} from './video/frames'
import {
  defaultMediaIndex,
  type MediaItem,
  type PageMedia,
  resolveTarget,
} from './video/media'
import { setTranscriptTranslator } from './video/native'
import { PCM_SAMPLE_RATE, readTextTrackExpression } from './video/page-scripts'
import { youtubeWatchUrlForEmbed } from './video/transcript'

function mediaItem(overrides: Partial<MediaItem> = {}): MediaItem {
  return {
    index: 0,
    tag: 'video',
    title: '',
    src: 'https://example.com/clip.mp4',
    source: 'url',
    drm: false,
    duration: 120,
    currentTime: 0,
    paused: true,
    ended: false,
    muted: false,
    playbackRate: 1,
    readyState: 4,
    networkState: 1,
    videoWidth: 1280,
    videoHeight: 720,
    rect: { x: 0, y: 0, width: 640, height: 360 },
    tracks: [],
    ...overrides,
  }
}

function pageMedia(overrides: Partial<PageMedia> = {}): PageMedia {
  return {
    url: 'https://example.com/watch',
    title: 'A talk',
    lang: 'en',
    visibility: 'visible',
    viewport: { width: 1280, height: 800, scrollX: 0, scrollY: 0, dpr: 1 },
    media: [mediaItem()],
    embeds: [],
    ...overrides,
  }
}

describe('captions', () => {
  it('formats clock times', () => {
    expect(clock(0)).toBe('00:00')
    expect(clock(75.9)).toBe('01:15')
    expect(clock(3725)).toBe('1:02:05')
  })

  it('parses WebVTT with headers, notes, settings and markup', () => {
    const vtt = [
      'WEBVTT',
      '',
      'NOTE a comment --> not a cue',
      '',
      'intro',
      '00:00:01.000 --> 00:00:03.500 align:start',
      '<v Ann>Hello &amp; <i>welcome</i></v>',
      '',
      '00:04.000 --> 00:06.000',
      'Second <00:00:04.500>line',
      'continues',
    ].join('\n')
    expect(looksLikeCaptionFile(vtt)).toBe(true)
    expect(parseCaptionFile(vtt)).toEqual([
      { start: 1, end: 3.5, text: 'Hello & welcome' },
      { start: 4, end: 6, text: 'Second line continues' },
    ])
  })

  it('keeps angle-bracket words from caption files', () => {
    const vtt = `WEBVTT

00:00.000 --> 00:03.000
Wrap it in a &lt;div&gt; tag, not a &lt;span&gt;

00:03.000 --> 00:06.000
if a &lt; b and c &gt; d
`
    expect(normalizeCues(parseCaptionFile(vtt)).map((cue) => cue.text)).toEqual(
      ['Wrap it in a <div> tag, not a <span>', 'if a < b and c > d'],
    )
  })

  it('parses SRT with comma decimals and CRLF', () => {
    const srt =
      '1\r\n00:00:01,250 --> 00:00:02,000\r\nOne\r\n\r\n2\r\n01:00:00,000 --> 01:00:01,000\r\nTwo'
    expect(parseCaptionFile(srt)).toEqual([
      { start: 1.25, end: 2, text: 'One' },
      { start: 3600, end: 3601, text: 'Two' },
    ])
    expect(looksLikeCaptionFile('<html><body>nope</body></html>')).toBe(false)
  })

  it('drops rolling repeats from two-line captions', () => {
    const lines = (gap: number) =>
      normalizeCues([
        { start: 0, end: 2, text: 'hello everyone' },
        {
          start: 2 + gap,
          end: 4 + gap,
          text: 'hello everyone\nwelcome back',
        },
        {
          start: 4 + gap,
          end: 6 + gap,
          text: 'welcome back\ntoday we cook',
        },
        {
          start: 6 + gap,
          end: 8 + gap,
          text: 'today we cook\nsoup',
        },
      ]).map((cue) => cue.text)
    expect(lines(0)).toEqual([
      'hello everyone',
      'welcome back',
      'today we cook',
      'soup',
    ])
    expect(lines(0.01)).toEqual(lines(0))
  })

  it('keeps words whole when a caption starts like the one before', () => {
    const cues = normalizeCues([
      { start: 0, end: 1, text: 'No' },
      { start: 1, end: 2, text: 'Nobody is here' },
      { start: 2, end: 3, text: 'I' },
      { start: 3, end: 4, text: 'It was late' },
    ])
    expect(cues.map((cue) => cue.text)).toEqual([
      'No',
      'Nobody is here',
      'I',
      'It was late',
    ])
  })

  it('keeps a leading word that only repeats a one-word tail before it', () => {
    const cues = normalizeCues([
      { start: 0, end: 1, text: 'I think' },
      { start: 1, end: 2, text: 'I think so' },
      { start: 2, end: 3, text: 'so we went home' },
    ])
    expect(cues.map((cue) => cue.text)).toEqual([
      'I think',
      'so',
      'so we went home',
    ])
  })

  it('drops roll-up repeats and merges cues into timed lines', () => {
    const cues = normalizeCues([
      { start: 2, end: 3, text: 'hello there' },
      { start: 0, end: 2, text: 'hello' },
      { start: 3, end: 4, text: 'hello there' },
      { start: 20, end: 22, text: 'later' },
    ])
    expect(cues.map((cue) => cue.text)).toEqual(['hello', 'there', 'later'])
    const merged = mergeLines(cues, 15)
    expect(formatTranscript(merged)).toBe('[00:00] hello there\n[00:20] later')
    expect(clipLines(cues, 10, null).map((cue) => cue.text)).toEqual(['later'])
  })
})

describe('audio', () => {
  it('writes a 16-bit mono WAV header', () => {
    const wav = encodeWav(new Int16Array([1, -1, 300]), 16_000)
    const view = new DataView(wav.buffer)
    expect(new TextDecoder().decode(wav.subarray(0, 4))).toBe('RIFF')
    expect(new TextDecoder().decode(wav.subarray(8, 12))).toBe('WAVE')
    expect(view.getUint16(22, true)).toBe(1)
    expect(view.getUint32(24, true)).toBe(16_000)
    expect(view.getUint32(40, true)).toBe(6)
    expect(view.getInt16(48, true)).toBe(300)
  })

  it('cuts segments at the quietest moment near the target length', () => {
    const rate = 1_000
    const pcm = new Int16Array(rate * 25).fill(8_000)
    // Silence around 11.5 s: the first cut should land there, not at 10 s.
    pcm.fill(0, Math.round(rate * 11.3), Math.round(rate * 11.7))
    const segments = segmentPcm(pcm, rate, rate * 10)
    expect(segments.length).toBeGreaterThanOrEqual(2)
    const firstCut = (segments[0]?.end ?? 0) / rate
    expect(firstCut).toBeGreaterThan(11.2)
    expect(firstCut).toBeLessThan(11.8)
    expect(segments.at(-1)?.end).toBe(pcm.length)
    expect(segments[0]?.rms).toBeGreaterThan(0)
  })

  it('maps decoded samples linearly and recorded samples by element time', () => {
    const linear = pcmTimeline({ from: 30, sampleRate: 16_000, speed: 1 })
    expect(linear(16_000 * 5)).toBe(35)
    // Recorded at 2x: each 4096-sample buffer covers 0.512 s of video.
    const marks: [number, number][] = [
      [0, 10.512],
      [4096, 11.024],
      [8192, 40.512],
    ]
    const recorded = pcmTimeline({
      from: 10,
      sampleRate: 16_000,
      speed: 2,
      marks,
    })
    expect(recorded(0)).toBeCloseTo(10, 3)
    expect(recorded(4096 + 2048)).toBeCloseTo(10.768, 3)
    // After a jump (a stall or seek), times follow the element, not the clock.
    expect(recorded(8192)).toBeCloseTo(40, 1)
  })
})

describe('frames planning', () => {
  it('spreads a count over the range', () => {
    expect(planFrameTimes({ duration: 100, count: 4 })).toEqual([
      12.5, 37.5, 62.5, 87.5,
    ])
    expect(planFrameTimes({ duration: 100, from: 50, count: 2 })).toEqual([
      62.5, 87.5,
    ])
  })

  it('steps by interval, clamps explicit times and dedupes', () => {
    expect(planFrameTimes({ duration: 10, interval: 4 })).toEqual([0.05, 4, 8])
    expect(planFrameTimes({ duration: 10, at: [3, 3, 12, 10] })).toEqual([
      3, 9.95,
    ])
  })

  it('caps scene-detection candidates', () => {
    const times = sceneCandidateTimes({ duration: 3_600 })
    expect(times.length).toBeLessThanOrEqual(241)
    expect(sceneCandidateTimes({ duration: 10, interval: 2 })).toHaveLength(6)
  })

  it('measures picture change and black frames', () => {
    const black = new Array(144).fill(3)
    const grey = new Array(144).fill(128)
    expect(isBlackSignature(black)).toBe(true)
    expect(isBlackSignature(grey)).toBe(false)
    expect(signatureDistance(black, grey)).toBe(125)
    expect(signatureDistance(grey, grey)).toBe(0)
  })
})

describe('target choice', () => {
  it('picks the largest video with a source by default', () => {
    const media = [
      mediaItem({ index: 0, rect: { x: 0, y: 0, width: 100, height: 50 } }),
      mediaItem({ index: 1, source: 'none' }),
      mediaItem({ index: 2, rect: { x: 0, y: 0, width: 900, height: 500 } }),
      mediaItem({ index: 3, tag: 'audio' }),
    ]
    expect(defaultMediaIndex(media)).toBe(2)
  })

  it('picks the video in view that is playing by default', () => {
    const viewport = { width: 1280, height: 763 }
    const feed = (playingIndex: number) =>
      [-763, 0, 763].map((top, index) =>
        mediaItem({
          index,
          rect: { x: 0, y: top, width: 1280, height: 763 },
          paused: index !== playingIndex,
        }),
      )
    expect(defaultMediaIndex(feed(1), viewport)).toBe(1)
    // An off-screen player still loses to the one on screen.
    expect(defaultMediaIndex(feed(0), viewport)).toBe(1)
    // With two players in view, the one playing wins over the bigger paused one.
    const two = [
      mediaItem({
        index: 0,
        rect: { x: 0, y: 0, width: 1280, height: 800 },
        paused: true,
      }),
      mediaItem({
        index: 1,
        rect: { x: 600, y: 0, width: 640, height: 360 },
        paused: false,
      }),
    ]
    expect(defaultMediaIndex(two, { width: 1280, height: 800 })).toBe(1)
  })

  it('numbers embeds after media and explains bad indexes', () => {
    const page = pageMedia({
      embeds: [
        {
          url: 'https://www.youtube.com/embed/abcdefghijk',
          host: 'www.youtube.com',
          title: '',
          width: 560,
          height: 315,
        },
      ],
    })
    const embed = resolveTarget(page, 1)
    expect(typeof embed !== 'string' && embed.kind).toBe('embed')
    expect(resolveTarget(page, 5)).toContain('there is no video 5')
    const onlyEmbed = resolveTarget({ ...page, media: [] }, undefined)
    expect(typeof onlyEmbed !== 'string' && onlyEmbed.kind).toBe('embed')
    expect(
      resolveTarget({ ...page, media: [], embeds: [] }, undefined),
    ).toContain('no video or audio')
  })

  it('turns YouTube embeds into watch URLs', () => {
    expect(
      youtubeWatchUrlForEmbed(
        'https://www.youtube-nocookie.com/embed/abcdefghijk?rel=0',
      ),
    ).toBe('https://www.youtube.com/watch?v=abcdefghijk')
    expect(youtubeWatchUrlForEmbed('https://player.vimeo.com/video/1')).toBe(
      undefined,
    )
  })
})

/**
 * A page that answers the video tool's in-page scripts by recognizing each
 * one. `decoded` is the PCM a decode would leave on the page.
 */
function fakePage(input: {
  media: PageMedia
  textTrack?: { cues: { start: number; end: number; text: string }[] }
  decoded?: Int16Array
  recording?: { time: number }
}) {
  const evaluated: string[] = []
  /** Scripts that ran as if the user had clicked the page. */
  const asClick: string[] = []
  const value = (expression: string): unknown => {
    if (expression.includes('items.push({')) return input.media
    if (expression.includes('const usable =')) {
      const cues = input.textTrack?.cues ?? []
      return {
        tracks: cues.length
          ? [
              {
                kind: 'captions',
                label: 'English',
                language: 'en',
                src: '',
                cues: cues.length,
              },
            ]
          : [],
        chosen: cues.length ? 0 : null,
        cues,
      }
    }
    if (expression.includes('captionUrl')) return []
    if (input.recording) {
      if (expression.includes('a recording is already running')) {
        return { ok: true }
      }
      if (expression.includes('state.samples / state.context.sampleRate')) {
        return {
          running: true,
          time: input.recording.time,
          ended: true,
          paused: false,
          seconds: 0,
          readyState: 4,
        }
      }
      if (expression.includes('const pcm = new Int16Array(state.samples)')) {
        return { samples: 0, marks: [], peak: 1, restored: true }
      }
    }
    if (expression.includes('OfflineAudioContext')) {
      return input.decoded
        ? {
            ok: true,
            samples: input.decoded.length,
            duration: input.decoded.length / PCM_SAMPLE_RATE,
            bytes: 1000,
          }
        : { ok: false, error: 'undecodable: test' }
    }
    if (expression.includes('subarray(')) {
      const match = /subarray\((\d+), (\d+)\)/.exec(expression)
      const slice = (input.decoded ?? new Int16Array()).subarray(
        Number(match?.[1]),
        Number(match?.[2]),
      )
      return Buffer.from(
        slice.buffer,
        slice.byteOffset,
        slice.byteLength,
      ).toString('base64')
    }
    return true
  }
  const pageSession = {
    Runtime: {
      evaluate: async ({
        expression,
        userGesture,
      }: {
        expression: string
        userGesture?: boolean
      }) => {
        evaluated.push(expression)
        if (userGesture) asClick.push(expression)
        return { result: { value: value(expression) } }
      },
    },
    Emulation: { setFocusEmulationEnabled: async () => ({}) },
    Page: { setWebLifecycleState: async () => ({}) },
  }
  const session = {
    pages: {
      getSession: async () => ({ session: pageSession, sessionId: 's1' }),
      getInfo: () => undefined,
      getTabId: () => undefined,
    },
  } as unknown as BrowserSession
  return { session, evaluated, asClick }
}

function textOf(result: {
  content: { type: string; text?: string }[]
}): string {
  return result.content.map((item) => item.text ?? '').join('\n')
}

describe('caption language', () => {
  async function readTrack(
    language: string | undefined,
    tracks: {
      language: string
      label?: string
      isDefault?: boolean
      text: string
    }[],
  ): Promise<string | undefined> {
    const textTracks = tracks.map((track) => ({
      kind: 'captions',
      label: track.label ?? '',
      language: track.language,
      mode: track.isDefault ? 'showing' : 'disabled',
      cues: [{ startTime: 0, endTime: 1, text: track.text }],
    }))
    const videoEl = {
      tagName: 'VIDEO',
      querySelectorAll: (selector: string) =>
        selector === 'track'
          ? textTracks.map((track, index) => ({
              track,
              src: '',
              readyState: 2,
              default: Boolean(tracks[index]?.isDefault),
            }))
          : [],
      textTracks,
    }
    const document = {
      querySelectorAll: (selector: string) =>
        selector === 'video, audio' ? [videoEl] : [],
      documentElement: { lang: 'en' },
    }
    const navigator = { language: 'en-US' }
    const location = { href: 'https://example.com/watch' }
    const run = new Function(
      'document',
      'navigator',
      'location',
      `return ${readTextTrackExpression(0, language)}`,
    )
    const read = (await run(document, navigator, location)) as {
      chosen: number | null
      cues: { text: string }[]
    }
    return read.cues[0]?.text
  }

  it('matches a region tag like de-DE to a de caption track', async () => {
    const tracks = [
      { language: 'en', label: 'English', isDefault: true, text: 'Hello' },
      { language: 'de', label: 'German', text: 'Hallo' },
    ]
    expect(await readTrack('de', tracks)).toBe('Hallo')
    expect(await readTrack('de-DE', tracks)).toBe('Hallo')
    expect(await readTrack(undefined, tracks)).toBe('Hello')
  })
})

describe('video tool', () => {
  afterEach(() => {
    setVideoSpeechTranscriber(undefined)
    clearVideoCaches()
  })

  it('lists players, sources, DRM, captions and embeds', async () => {
    const { session } = fakePage({
      media: pageMedia({
        media: [
          mediaItem({
            tracks: [
              {
                kind: 'captions',
                label: 'English',
                language: 'en',
                mode: 'disabled',
                cues: null,
                src: 'https://example.com/en.vtt',
                isDefault: true,
              },
            ],
          }),
          mediaItem({
            index: 1,
            source: 'mse',
            drm: true,
            frameUrl: 'https://example.com/frame',
          }),
        ],
        embeds: [
          {
            url: 'https://player.vimeo.com/video/1',
            host: 'player.vimeo.com',
            title: 'Demo',
            width: 640,
            height: 360,
          },
        ],
      }),
    })
    const result = await executeTool(video, { page: 1 }, { session })
    const text = textOf(result)
    expect(result.isError).toBeUndefined()
    expect(text).toContain('[0] video')
    expect(text).toContain('02:00 · paused at 00:00')
    expect(text).toContain('caption tracks: English / en / captions')
    expect(text).toContain('in frame https://example.com/frame')
    expect(text).toContain('stream (MediaSource) · DRM-protected')
    expect(text).toContain(
      '[2] player.vimeo.com "Demo": https://player.vimeo.com/video/1',
    )
  })

  it('reads a page without counting as a click, which would allow autoplay', async () => {
    const { session, evaluated, asClick } = fakePage({
      media: pageMedia({ media: [mediaItem({ readyState: 0 })] }),
      textTrack: { cues: [{ start: 1, end: 3, text: 'First words.' }] },
    })
    await executeTool(video, { page: 1 }, { session })
    await executeTool(video, { action: 'transcript', page: 1 }, { session })
    expect(evaluated.length).toBeGreaterThan(2)
    expect(asClick).toEqual([])
  })

  it('returns a caption track as a timestamped, fenced transcript', async () => {
    const { session } = fakePage({
      media: pageMedia(),
      textTrack: {
        cues: [
          { start: 1, end: 3, text: 'First words.' },
          { start: 40, end: 42, text: 'Later <b>words</b>.' },
        ],
      },
    })
    const result = await executeTool(
      video,
      { action: 'transcript', page: 1 },
      { session },
    )
    const text = textOf(result)
    expect(text).toContain("Source: the video's caption track (English, en)")
    expect(text).toContain('[00:01] First words.')
    expect(text).toContain('[00:40] Later words.')
    expect(text).toContain('UNTRUSTED_PAGE_CONTENT')
    expect(result.structuredContent).toMatchObject({
      source: 'text-track',
      lines: 2,
    })
  })

  it('says so when there are no captions and no speech engine', async () => {
    const { session } = fakePage({ media: pageMedia() })
    const result = await executeTool(
      video,
      { action: 'transcript', page: 1 },
      { session },
    )
    expect(result.isError).toBe(true)
    expect(textOf(result)).toContain(
      'on-device speech recognition is not available',
    )
  })

  it('refuses audio transcription of DRM video', async () => {
    setVideoSpeechTranscriber(async () => ({ text: 'x' }))
    const { session } = fakePage({
      media: pageMedia({ media: [mediaItem({ drm: true, source: 'mse' })] }),
    })
    const result = await executeTool(
      video,
      { action: 'transcript', page: 1, source: 'audio' },
      { session },
    )
    expect(result.isError).toBe(true)
    expect(textOf(result)).toContain('DRM-protected')
  })

  it('decodes a direct file and transcribes it in timed segments', async () => {
    // 70 s of tone with a quiet gap near 30 s, then silence at the end.
    const pcm = new Int16Array(PCM_SAMPLE_RATE * 70)
    for (let i = 0; i < PCM_SAMPLE_RATE * 60; i++) {
      pcm[i] = Math.round(Math.sin(i / 5) * 6_000)
    }
    pcm.fill(0, PCM_SAMPLE_RATE * 29.5, PCM_SAMPLE_RATE * 30.5)
    const calls: number[] = []
    setVideoSpeechTranscriber(async ({ audio, mediaType }) => {
      expect(mediaType).toBe('audio/wav')
      calls.push(audio.length)
      return { text: `part ${calls.length}`, engine: 'test-engine' }
    })
    const { session } = fakePage({
      media: pageMedia({ media: [mediaItem({ duration: 70 })] }),
      decoded: pcm,
    })
    const result = await executeTool(
      video,
      { action: 'transcript', page: 1, source: 'audio' },
      { session },
    )
    const text = textOf(result)
    expect(result.isError).toBeUndefined()
    expect(text).toContain('on-device speech recognition (test-engine)')
    expect(text).toContain('decoded from the media file')
    expect(text).toContain('[00:00] part 1')
    expect(text).toMatch(/\[00:30\] part 2/)
    // The silent tail is never sent to the engine.
    expect(calls).toHaveLength(2)
    expect(text).not.toContain('Continue with')
  })

  it('times a spoken phrase to the word and reuses the transcript', async () => {
    const pcm = new Int16Array(PCM_SAMPLE_RATE * 20)
    for (let i = 0; i < pcm.length; i++) pcm[i] = Math.sin(i / 5) * 6_000
    let calls = 0
    setVideoSpeechTranscriber(async ({ words }) => {
      calls++
      expect(words).toBe(true)
      return {
        text: 'we use the gradient descent method',
        engine: 'test-engine',
        words: [
          { text: 'we', start: 1, end: 1.2 },
          { text: 'use', start: 1.3, end: 1.5 },
          { text: 'the', start: 1.6, end: 1.7 },
          { text: 'gradient', start: 3.1, end: 3.6 },
          { text: 'descent', start: 3.7, end: 4.2 },
          { text: 'method', start: 4.3, end: 4.8 },
        ],
      }
    })
    const { session } = fakePage({
      media: pageMedia({ media: [mediaItem({ duration: 20 })] }),
      decoded: pcm,
    })
    const found = await executeTool(
      video,
      {
        action: 'find',
        page: 1,
        query: ['gradient descents', 'momentum'],
        searchIn: 'speech',
        source: 'audio',
      },
      { session },
    )
    expect(found.isError).toBeFalsy()
    expect(found.structuredContent).toMatchObject({
      said: [{ phrase: 'gradient descents', time: 3.1, end: 4.2 }],
      shown: [],
    })
    expect(textOf(found)).toContain('"momentum"')
    // The transcript (with word timings) serves the next question too.
    const moment = await executeTool(
      video,
      { action: 'moment', page: 1, time: '00:04', source: 'audio', window: 5 },
      { session },
    )
    expect(calls).toBe(1)
    expect(textOf(moment)).toContain('Reused the transcript')
    // The 1.4 s pause before "gradient" starts a new line.
    expect(textOf(moment)).toContain('  [00:01] we use the\n> [00:03] gradient')
  })

  it('does not ask to continue past the end of a stream', async () => {
    setVideoSpeechTranscriber(async () => ({ text: 'hello', engine: 'test' }))
    const { session } = fakePage({
      media: pageMedia({
        media: [mediaItem({ source: 'mse', duration: 8.04 })],
      }),
      recording: { time: 8.04 },
    })
    const result = await executeTool(
      video,
      { action: 'transcript', page: 1, source: 'audio', to: 60 },
      { session },
    )
    expect(textOf(result)).not.toContain('Continue with')
    expect((result.structuredContent as { next?: number }).next).toBeUndefined()
  })

  it('translates a transcript on this device, keeping the original', async () => {
    setTranscriptTranslator(async ({ texts, to }) => ({
      texts: texts.map((text) => `${to}:${text}`),
      source: 'en',
      target: to,
      engine: 'test',
    }))
    try {
      const { session } = fakePage({
        media: pageMedia(),
        textTrack: { cues: [{ start: 1, end: 3, text: 'Good morning.' }] },
      })
      const result = await executeTool(
        video,
        { action: 'transcript', page: 1, translate: 'fr' },
        { session },
      )
      expect(textOf(result)).toContain('[00:01] fr:Good morning.')
      expect(textOf(result)).toContain(
        'Translated from en to fr on this device',
      )
      const segments = (result.structuredContent as { segments: unknown[] })
        .segments
      expect(segments[0]).toMatchObject({ original: 'Good morning.' })
    } finally {
      setTranscriptTranslator(undefined)
    }
  })

  it('translates into English when translate is just true', async () => {
    const targets: string[] = []
    setTranscriptTranslator(async ({ texts, to }) => {
      targets.push(to)
      return to === 'en' && texts[0]?.startsWith('Good')
        ? { texts, source: 'en', target: 'en', engine: 'test', unchanged: true }
        : {
            texts: texts.map((text) => `en:${text}`),
            source: 'es',
            target: to,
            engine: 'test',
          }
    })
    try {
      const { session } = fakePage({
        media: pageMedia(),
        textTrack: { cues: [{ start: 1, end: 3, text: 'Buenos días.' }] },
      })
      const result = await executeTool(
        video,
        { action: 'transcript', page: 1, translate: true },
        { session },
      )
      expect(targets).toEqual(['en'])
      expect(textOf(result)).toContain('[00:01] en:Buenos días.')
      clearVideoCaches()
      const english = fakePage({
        media: pageMedia(),
        textTrack: { cues: [{ start: 1, end: 3, text: 'Good morning.' }] },
      })
      const same = await executeTool(
        video,
        { action: 'transcript', page: 1, translate: 'English' },
        { session: english.session },
      )
      expect(textOf(same)).toContain('already in en; nothing to translate')
      expect(textOf(same)).toContain('[00:01] Good morning.')
      const bad = await executeTool(
        video,
        { action: 'transcript', page: 1, translate: 'into klingon' },
        { session: english.session },
      )
      expect(bad.isError).toBe(true)
    } finally {
      setTranscriptTranslator(undefined)
    }
  })

  it('leaves translation to the agent without the on-device engine', async () => {
    const { session } = fakePage({
      media: pageMedia(),
      textTrack: { cues: [{ start: 1, end: 3, text: 'Good morning.' }] },
    })
    const result = await executeTool(
      video,
      { action: 'transcript', page: 1, translate: 'fr' },
      { session },
    )
    expect(textOf(result)).toContain('[00:01] Good morning.')
    expect(textOf(result)).toContain('translate it yourself into fr')
  })

  it('needs a query to find and a range to clip', async () => {
    const { session } = fakePage({ media: pageMedia() })
    const find = await executeTool(
      video,
      { action: 'find', page: 1 },
      { session },
    )
    expect(find.isError).toBe(true)
    expect(textOf(find)).toContain('find needs `query`')
    const clip = await executeTool(
      video,
      { action: 'clip', page: 1, from: 3 },
      { session },
    )
    expect(clip.isError).toBe(true)
    expect(textOf(clip)).toContain('`to`')
  })

  it('rejects an empty range', async () => {
    const { session } = fakePage({ media: pageMedia() })
    const result = await executeTool(
      video,
      { action: 'frames', page: 1, from: 10, to: 5 },
      { session },
    )
    expect(result.isError).toBe(true)
  })
})

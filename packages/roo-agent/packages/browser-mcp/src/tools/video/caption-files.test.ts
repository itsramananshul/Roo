import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { BrowserSession } from '@roo/browser-core/core/session'
import type { ProtocolApi } from '@roo/cdp-protocol/protocol-api'
import { parseHTML } from 'linkedom'
import { clearVideoCaches, transcriptFor, type VideoCall } from './call'
import type { MediaItem } from './media'
import { mediaTranscript } from './transcript'

const HOST = 'https://videos.example'

/** A page that runs the scripts for real; `loaded` are its earlier requests. */
function page(
  html: string,
  files: Record<string, string>,
  loaded: string[],
  video?: { textTracks?: unknown[] },
): ProtocolApi {
  const { document } = parseHTML(`<html><body>${html}</body></html>`)
  for (const el of document.querySelectorAll('video, audio, track, a')) {
    const [name, value] = el.hasAttribute('href')
      ? ['href', el.getAttribute('href')]
      : ['src', el.getAttribute('src')]
    Object.defineProperties(el, {
      [name as string]: { value: value ? HOST + value : '' },
      kind: { value: el.getAttribute('kind') ?? 'subtitles' },
      muted: { value: el.hasAttribute('muted') },
      loop: { value: el.hasAttribute('loop') },
      // Tracks that gave no cues: the files are what is left.
      textTracks: { value: video?.textTracks ?? [] },
    })
  }
  const globals = {
    window: {},
    document,
    location: { href: `${HOST}/watch` },
    navigator: { language: 'en' },
    performance: {
      getEntriesByType: () => loaded.map((path) => ({ name: HOST + path })),
    },
    fetch: async (url: string) =>
      new Response(files[url.slice(HOST.length)] ?? '', {
        status: files[url.slice(HOST.length)] ? 200 : 404,
      }),
  }
  return {
    Runtime: {
      evaluate: async ({ expression }: { expression: string }) => ({
        result: {
          value: await new Function(
            ...Object.keys(globals),
            `return ${expression}`,
          )(...Object.values(globals)),
        },
      }),
    },
  } as unknown as ProtocolApi
}

async function captionsOf(input: {
  html: string
  files: Record<string, string>
  loaded?: string[]
  index?: number
}): Promise<string> {
  const outcome = await mediaTranscript({
    ctx: { session: {} as BrowserSession },
    session: page(input.html, input.files, input.loaded ?? []),
    pageUrl: `${HOST}/watch`,
    item: { index: input.index ?? 0 } as MediaItem,
    options: { source: 'captions', speed: 2 },
  })
  return outcome.lines.map((line) => line.text).join(' ')
}

const said = (text: string) => `WEBVTT\n\n00:00.000 --> 00:05.000\n${text}\n`

describe('caption files on a page with several videos', () => {
  const files = { '/a.vtt': said('first words'), '/b.vtt': said('second') }

  it("does not give a video another one's captions", async () => {
    const html =
      '<video src=/a.webm><track src=/a.vtt></video><video src=/b.webm></video>'
    const input = { html, files, loaded: ['/a.vtt'] }
    expect(await captionsOf(input)).toBe('first words')
    await expect(captionsOf({ ...input, index: 1 })).rejects.toThrow(
      'no captions',
    )
  })

  it('does not guess whose a file loaded by the page is', async () => {
    const html = '<video src=/a.webm></video><video src=/b.webm></video>'
    await expect(
      captionsOf({ html, files, loaded: ['/a.vtt'], index: 1 }),
    ).rejects.toThrow('no captions')
  })

  it('takes the link next to the video', async () => {
    const html = `
      <div><video src=/a.webm></video><p><a href=/a.vtt>Captions</a></p></div>
      <div><video src=/b.webm></video><p><a href=/b.vtt>Captions</a></p></div>`
    expect(await captionsOf({ html, files })).toBe('first words')
    expect(await captionsOf({ html, files, index: 1 })).toBe('second')
  })

  it('still finds loaded captions beside a silent background video', async () => {
    const html =
      '<video src=/bg.webm muted loop></video><video src=/b.webm></video>'
    expect(
      await captionsOf({ html, files, loaded: ['/b.vtt'], index: 1 }),
    ).toBe('second')
  })
})

describe('preview thumbnails of the time bar', () => {
  const html = '<video src=/a.webm></video>'
  const thumbs = (cue: (n: number) => string) =>
    `WEBVTT\n\n00:00.000 --> 00:05.000\n${cue(0)}\n\n00:05.000 --> 00:10.000\n${cue(160)}\n`

  it.each([
    ['parts of one picture', (n: number) => `sprite.jpg#xywh=${n},0,160,90`],
    ['a picture per cue', (n: number) => `/thumbs/${n}.webp?v=2`],
    ['no file ending', (n: number) => `/image?id=7#xywh=${n},0,160,90`],
  ])('are not a transcript: %s', async (_name, cue) => {
    const files = { '/thumbs.vtt': thumbs(cue), '/en.vtt': said('hello') }
    await expect(
      captionsOf({ html, files, loaded: ['/thumbs.vtt'] }),
    ).rejects.toThrow('no captions')
    expect(
      await captionsOf({ html, files, loaded: ['/thumbs.vtt', '/en.vtt'] }),
    ).toBe('hello')
  })

  it('keeps speech that names a picture file', async () => {
    const files = { '/en.vtt': said('Now open photo.jpg') }
    expect(await captionsOf({ html, files, loaded: ['/en.vtt'] })).toBe(
      'Now open photo.jpg',
    )
  })
})

const at = (start: number, end: number, text: string) =>
  `WEBVTT\n\n00:${String(start).padStart(2, '0')}.000 --> 00:${String(end).padStart(2, '0')}.000\n${text}\n`

describe('captions delivered in pieces', () => {
  const pieces = {
    '/sub-0.vtt': at(0, 3, 'piece zero'),
    '/sub-1.vtt': at(0, 3, 'piece one'),
    '/sub-2.vtt': at(0, 3, 'piece two'),
    '/sub-3.vtt': at(0, 3, 'piece three'),
  }
  const loaded = ['/sub-0.vtt', '/sub-1.vtt', '/sub-2.vtt', '/sub-3.vtt']
  const transcript = (files: Record<string, string>) =>
    mediaTranscript({
      ctx: { session: {} as BrowserSession },
      session: page('<video src=/a.webm></video>', files, loaded),
      pageUrl: `${HOST}/watch`,
      item: { index: 0, duration: 12 } as MediaItem,
      options: { source: 'captions', speed: 1 },
    })

  it('joins numbered caption files with local times into one transcript', async () => {
    const outcome = await transcript(pieces)
    expect(outcome.lines.map((line) => line.text)).toEqual([
      'piece zero',
      'piece one',
      'piece two',
      'piece three',
    ])
    expect(outcome.lines.map((line) => line.start)).toEqual([0, 3, 6, 9])
    expect(outcome.next).toBeUndefined()
    expect(outcome.partial).toBeUndefined()
  })

  it('keeps absolute times in numbered caption files', async () => {
    const outcome = await transcript({
      '/sub-0.vtt': at(0, 3, 'piece zero'),
      '/sub-1.vtt': at(3, 6, 'piece one'),
      '/sub-2.vtt': at(6, 9, 'piece two'),
      '/sub-3.vtt': at(9, 12, 'piece three'),
    })
    expect(outcome.lines.map((line) => line.start)).toEqual([0, 3, 6, 9])
    expect(outcome.lines.map((line) => line.text)).toEqual([
      'piece zero',
      'piece one',
      'piece two',
      'piece three',
    ])
  })
})

describe('a live stream transcript', () => {
  it('is not reused from an earlier call', async () => {
    clearVideoCaches()
    const track = {
      kind: 'subtitles',
      label: 'English',
      language: 'en',
      mode: 'showing',
      cues: [{ startTime: 0, endTime: 4, text: 'what is said now' }],
    }
    const session = page('<video src=/live.webm></video>', {}, [], {
      textTracks: [track],
    })
    const call = {
      ctx: { session: {} as BrowserSession },
      session,
      page: { url: `${HOST}/live` },
      target: {
        kind: 'media',
        item: { index: 0, src: 'blob:live', duration: 'live' },
      },
      args: { page: 1, source: 'auto', speed: 1 },
      notes: [],
      budget: { remainingMs: () => undefined, expired: () => false },
    } as unknown as VideoCall
    expect((await transcriptFor(call)).lines.map((line) => line.text)).toEqual([
      'what is said now',
    ])
    track.cues = [{ startTime: 0, endTime: 24, text: 'what is said later' }]
    const again = await transcriptFor(call)
    expect(again.lines.map((line) => line.text)).toEqual(['what is said later'])
    expect(again.notes.join(' ')).not.toContain('Reused')
  })

  it('is not reused when its length is not known yet', async () => {
    clearVideoCaches()
    const track = {
      kind: 'subtitles',
      label: 'English',
      language: 'en',
      mode: 'showing',
      cues: [{ startTime: 0, endTime: 4, text: 'what is said now' }],
    }
    const session = page('<video src=/live.webm></video>', {}, [], {
      textTracks: [track],
    })
    const call = {
      ctx: { session: {} as BrowserSession },
      session,
      page: { url: `${HOST}/unknown-length` },
      target: {
        kind: 'media',
        item: { index: 0, src: 'blob:live', duration: null },
      },
      args: { page: 1, source: 'auto', speed: 1 },
      notes: [],
      budget: { remainingMs: () => undefined, expired: () => false },
    } as unknown as VideoCall
    expect((await transcriptFor(call)).lines.map((line) => line.text)).toEqual([
      'what is said now',
    ])
    track.cues = [{ startTime: 0, endTime: 24, text: 'what is said later' }]
    const again = await transcriptFor(call)
    expect(again.lines.map((line) => line.text)).toEqual(['what is said later'])
    expect(again.notes.join(' ')).not.toContain('Reused')
  })
})

describe('captions that have loaded only part of the video', () => {
  it('says so and does not remember the partial text as complete', async () => {
    clearVideoCaches()
    const cues = [{ startTime: 0, endTime: 4, text: 'first words' }]
    const track = {
      kind: 'subtitles',
      label: 'English',
      language: 'en',
      mode: 'showing',
      cues,
    }
    const session = page('<video src=/a.webm></video>', {}, [], {
      textTracks: [track],
    })
    const call = {
      ctx: { session: {} as BrowserSession },
      session,
      page: { url: `${HOST}/watch` },
      target: {
        kind: 'media',
        item: { index: 0, src: `${HOST}/a.webm`, duration: 12 },
      },
      args: { page: 1, source: 'auto', speed: 1 },
      notes: [],
      budget: { remainingMs: () => undefined, expired: () => false },
    } as unknown as VideoCall
    const first = await transcriptFor(call)
    expect(first.lines.map((line) => line.text)).toEqual(['first words'])
    expect(first.next).toBeCloseTo(4, 1)
    expect(first.notes.join(' ')).toContain('only up to 00:04')
    cues.push({ startTime: 4, endTime: 12, text: 'rest words' })
    const again = await transcriptFor(call)
    expect(again.lines.map((line) => line.text)).toEqual([
      'first words',
      'rest words',
    ])
    expect(again.notes.join(' ')).not.toContain('Reused')
  })

  it('does not report a full track as partial when to is past the end', async () => {
    const track = {
      kind: 'subtitles',
      label: 'English',
      language: 'en',
      mode: 'showing',
      cues: [{ startTime: 0, endTime: 12, text: 'all words' }],
    }
    const session = page('<video src=/a.webm></video>', {}, [], {
      textTracks: [track],
    })
    const outcome = await mediaTranscript({
      ctx: { session: {} as BrowserSession },
      session,
      pageUrl: `${HOST}/watch`,
      item: { index: 0, src: `${HOST}/a.webm`, duration: 12 } as MediaItem,
      options: { source: 'captions', speed: 1, to: 60 },
    })
    expect(outcome.lines.map((line) => line.text)).toEqual(['all words'])
    expect(outcome.partial).toBeUndefined()
    expect(outcome.next).toBeUndefined()
    expect(outcome.notes.join(' ')).not.toContain('only up to')
  })
})

describe('YouTube caption language', () => {
  it('asks the YouTube reader for the requested language', async () => {
    const fixture = (name: string) =>
      readFileSync(join(import.meta.dir, '../web-read/fixtures', name), 'utf8')
    const html = fixture('youtube-watch.html')
    const json3 = fixture('youtube-timedtext.json3')
    const fetched: string[] = []
    const window = {
      ytInitialPlayerResponse: JSON.parse(
        /ytInitialPlayerResponse = (\{.*?\});<\/script>/s.exec(html)?.[1] ??
          '{}',
      ),
    }
    const document = {
      querySelector: () => null,
      querySelectorAll: () => [],
      documentElement: { lang: 'en' },
    }
    const location = new URL('https://www.youtube.com/watch?v=abcDEF12345')
    const globals = {
      window,
      document,
      location,
      fetch: async (input: string) => {
        fetched.push(String(input))
        return {
          ok: true,
          status: 200,
          text: async () =>
            String(input).includes('/api/timedtext') ? json3 : '',
        }
      },
      performance: { getEntriesByType: () => [] },
      navigator: { language: 'en-US' },
    }
    const session = {
      Runtime: {
        evaluate: async ({ expression }: { expression: string }) => ({
          result: {
            value: await new Function(
              ...Object.keys(globals),
              `return ${expression}`,
            )(...Object.values(globals)),
          },
        }),
      },
    } as unknown as ProtocolApi
    const outcome = await mediaTranscript({
      ctx: { session: {} as BrowserSession },
      session,
      pageUrl: 'https://www.youtube.com/watch?v=abcDEF12345',
      item: { index: 0 } as MediaItem,
      options: { source: 'captions', language: 'de-DE', speed: 2 },
    })
    expect(outcome.source).toContain('German')
    expect(fetched[0]).toContain('lang=de')
  })
})

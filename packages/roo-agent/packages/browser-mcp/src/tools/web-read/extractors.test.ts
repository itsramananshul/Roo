import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseHTML } from 'linkedom'
import { planRead } from './extractor-registry'
import { feedToMarkdown, looksLikeFeed, parseFeed } from './feeds'
import { type JsonFetcher, parseGithubUrl, readGithub } from './github'
import {
  extractWithDefuddle,
  extractWithReadability,
  MIN_USEFUL_CHARS,
} from './html-extract'
import { redditJsonUrl, redditThreadToMarkdown } from './reddit'
import { classifyWalls, type PageSignals, pageSignalsExpression } from './walls'
import {
  isYoutubeWatchUrl,
  parseTranscript,
  type YoutubeProbe,
  youtubeProbeExpression,
  youtubeToMarkdown,
} from './youtube'

const fixture = (name: string) =>
  readFileSync(join(import.meta.dir, 'fixtures', name), 'utf8')

describe('main-content extraction', () => {
  it('reads an X post and its replies with the Defuddle site extractor', async () => {
    const result = await extractWithDefuddle(
      fixture('x-post.html'),
      'https://x.com/ada/status/1234567890123456789',
    )
    expect(result?.extractor).toBe('defuddle:twitter')
    expect(result?.markdown).toContain(
      'The Analytical Engine weaves algebraic patterns',
    )
    expect(result?.markdown).toContain('Charles Babbage')
    expect(result?.markdown).not.toContain('Explore')
  })

  it('keeps the article and drops the consent banner and chrome', async () => {
    const result = await extractWithDefuddle(
      fixture('article-consent.html'),
      'https://coastal.example/tide-pools-winter',
    )
    expect(result?.title).toBe('How Tide Pools Survive the Winter')
    expect(result?.author).toBe('Mira Okafor')
    expect(result?.markdown).toContain('## Slow metabolisms')
    expect(result?.markdown).not.toContain('812 partners')
    expect(result?.markdown).not.toContain('Kelp forests at night')
  })

  describe('on a page of repeated posts', () => {
    const filler =
      'This is an ordinary sentence about kettles and toasters, long enough to count as real text. '
    const numbers = [1, 2, 3, 4, 5]
    const text = (i: number) =>
      `<p>Answer number ${i}. ${filler.repeat(i === 1 ? 5 : 3)}</p>`
    const read = async (body: string) => {
      const result = await extractWithDefuddle(
        `<!doctype html><html><head><title>Kettles</title></head><body><nav><a href="/">Home</a></nav>${body}</body></html>`,
        'https://forum.example/kettles',
      )
      return numbers.filter((i) =>
        result?.markdown.includes(`Answer number ${i}.`),
      )
    }

    it.each([
      ['div.post', (i: number) => `<div class="post">${text(i)}</div>`],
      [
        'article.post',
        (i: number) => `<article class="post">${text(i)}</article>`,
      ],
      [
        'div.entry-content',
        (i: number) =>
          `<div class="entry"><h2>Title ${i}</h2><div class="entry-content">${text(i)}</div></div>`,
      ],
    ])('reads every %s, not only the first', async (_name, post) => {
      const posts = numbers.map(post).join('')
      expect(
        await read(`<div id="page"><h1>Kettles</h1>${posts}</div>`),
      ).toEqual(numbers)
    })

    it('leaves related articles elsewhere on the page out of an article', async () => {
      const related = [2, 3, 4]
        .map(
          (i) =>
            `<article class="post"><a href="/${i}">${text(i)}</a></article>`,
        )
        .join('')
      expect(
        await read(
          `<div id="page"><article class="post"><h1>Kettles</h1>${text(1).repeat(3)}</article><section class="more">${related}</section></div>`,
        ),
      ).toEqual([1])
    })

    it.each([
      ['main', '<main>', '</main>'],
      ['article.post', '<article class="post">', '</article>'],
      ['div.entry-content', '<div class="entry-content">', '</div>'],
    ])(
      'keeps an article in %s that links to a related card',
      async (_name, open, close) => {
        const title = (i: number) =>
          `Harbour ferry number ${i} returns to service after repairs`
        const cards = [2, 3, 4, 5]
          .map(
            (i) =>
              `<article class="card"><h3><a href="/${i}">${title(i)}</a></h3><p>Short words on it, ${i}.</p></article>`,
          )
          .join('')
        expect(
          await read(
            `${open}<h1>Kettles</h1>${text(1).repeat(3)}<p>Read also: <a href="/2">${title(2)}</a>.</p>${close}<section class="stories">${cards}</section>`,
          ),
        ).toEqual([1])
      },
    )

    it('leaves a lone card too short to pass for the article', async () => {
      const cards = [2, 3, 4, 5]
        .map(
          (i) =>
            `<article class="card"><h3><a href="/${i}">Harbour ferry ${i} returns to service after winter repairs</a></h3><p>Short words on it, ${i}.</p></article>`,
        )
        .join('')
      const paragraph =
        '<p>A kettle whistles when the steam leaves through the two plates in its lid, and the sound climbs as the water comes closer to the boil, until somebody takes it off the stove.</p>'
      const html = `<!doctype html><html><head><title>Kettles</title></head><body><div><h1>Kettles</h1>${paragraph.repeat(3)}</div><section class="stories">${cards}</section></body></html>`
      const url = 'https://kettles.example/whistle'
      const first = await extractWithDefuddle(html, url)
      expect(first?.markdown.length).toBeLessThan(MIN_USEFUL_CHARS)
      const second = extractWithReadability(html, url)
      expect(second?.markdown.match(/A kettle whistles/g)).toHaveLength(3)
    })

    it('keeps an article that quotes one of its comments', async () => {
      const comment = (i: number) =>
        `<p>Comment ${i}: my own kettle has whistled every morning for years.</p>`
      const comments = [2, 3, 4, 5]
        .map(
          (i) =>
            `<li><article class="comment-body">${comment(i)}</article></li>`,
        )
        .join('')
      expect(
        await read(
          `<main><h1>Kettles</h1>${text(1).repeat(3)}<blockquote>${comment(3)}</blockquote></main><ol class="comment-list">${comments}</ol>`,
        ),
      ).toEqual([1])
    })
  })

  it('falls back to Readability with the same guarantees', () => {
    const result = extractWithReadability(
      fixture('article-consent.html'),
      'https://coastal.example/tide-pools-winter',
    )
    expect(result?.extractor).toBe('readability')
    expect(result?.markdown).toContain('Periwinkles seal themselves')
    expect(result?.markdown).not.toContain('812 partners')
  })

  it('drops inline data: URIs but keeps alt text', async () => {
    const pixel = `data:image/png;base64,${'A'.repeat(5_000)}`
    const html = `<!doctype html><html><head><title>Pixels</title></head><body><article><h1>Pixels</h1>${'<p>Tide pools hold anemones, periwinkles and sculpins through the winter months.</p>'.repeat(6)}<p><img src="${pixel}" alt="Anemone at low tide"><img src="${pixel}" alt=""></p></article></body></html>`
    for (const result of [
      await extractWithDefuddle(html, 'https://coastal.example/pixels'),
      extractWithReadability(html, 'https://coastal.example/pixels'),
    ]) {
      expect(result?.markdown).toContain('periwinkles')
      expect(result?.markdown).not.toContain('data:')
    }
  })
})

describe('feeds', () => {
  it('parses RSS items with CDATA HTML summaries', () => {
    const feed = parseFeed(fixture('feed.rss'))
    expect(feed?.kind).toBe('rss')
    expect(feed?.items).toHaveLength(2)
    expect(feed?.items[0]).toMatchObject({
      title: 'How Tide Pools Survive the Winter',
      link: 'https://coastal.example/tide-pools-winter',
      author: 'Mira Okafor',
    })
    expect(feed?.items[0]?.summary).toContain('**salty refuge**')
    expect(feedToMarkdown(feed as NonNullable<typeof feed>)).toContain(
      '2. [Kelp forests at night](https://coastal.example/kelp-night)',
    )
  })

  it('parses Atom entries and prefers the alternate link', () => {
    const feed = parseFeed(fixture('feed.atom'))
    expect(feed?.kind).toBe('atom')
    expect(feed?.link).toBe('https://engine.example/')
    expect(feed?.items[0]).toMatchObject({
      title: 'Punched cards arrive',
      link: 'https://engine.example/cards',
      author: 'Ada Lovelace',
      summary: 'The first batch of cards is here.',
    })
  })

  it('recognizes feeds by content type or root element only', () => {
    expect(looksLikeFeed(fixture('feed.rss'))).toBe(true)
    expect(looksLikeFeed('{}', 'application/feed+json')).toBe(true)
    expect(looksLikeFeed(fixture('article-consent.html'), 'text/html')).toBe(
      false,
    )
  })
})

describe('reddit threads', () => {
  it('maps a thread URL to its same-origin .json view', () => {
    expect(
      redditJsonUrl(
        'https://www.reddit.com/r/marinebiology/comments/1abcde/what_is/',
      ),
    ).toBe(
      'https://www.reddit.com/r/marinebiology/comments/1abcde/what_is.json?raw_json=1&limit=500',
    )
    expect(redditJsonUrl('https://www.reddit.com/r/marinebiology/')).toBeNull()
    expect(redditJsonUrl('https://example.com/comments/1abc')).toBeNull()
  })

  it('renders the post and a nested comment tree', () => {
    const result = redditThreadToMarkdown(fixture('reddit-thread.json'))
    expect(result?.extractor).toBe('reddit-json')
    expect(result?.markdown).toContain('# What is the best book on tide pools?')
    expect(result?.markdown).toContain(
      '- **u/kelpfan** (64):\n  Between Pacific Tides is the classic.',
    )
    expect(result?.markdown).toContain(
      '  - **u/shorewalker** (12):\n    Thanks, ordering it now.',
    )
    expect(result?.markdown).toContain('… 7 more comments not loaded.')
  })

  it('counts a continue-this-thread link as missing replies', () => {
    const thread = [
      {
        kind: 'Listing',
        data: {
          children: [
            {
              kind: 't3',
              data: {
                title: 'Deep thread',
                subreddit_name_prefixed: 'r/x',
                author: 'a',
                created_utc: 1791800000,
                num_comments: 3,
                is_self: true,
                selftext: 'Body',
                url: '',
              },
            },
          ],
        },
      },
      {
        kind: 'Listing',
        data: {
          children: [
            {
              kind: 't1',
              data: {
                author: 'b',
                score: 5,
                body: 'Top comment',
                replies: {
                  kind: 'Listing',
                  data: {
                    children: [
                      {
                        kind: 'more',
                        data: { count: 0, id: '_', children: [] },
                      },
                    ],
                  },
                },
              },
            },
          ],
        },
      },
    ]
    const result = redditThreadToMarkdown(JSON.stringify(thread))
    expect(result?.markdown).toContain('more comments not loaded')
  })

  it('rejects bodies that are not a thread listing', () => {
    expect(redditThreadToMarkdown('{"kind":"Listing"}')).toBeNull()
    expect(redditThreadToMarkdown('<html>')).toBeNull()
  })
})

/** Runs the in-page YouTube probe against a stubbed page environment. */
async function runProbe(options: {
  withInitialResponse: boolean
  timedtext: string
  language?: string
}): Promise<{ probe: YoutubeProbe; fetched: string[] }> {
  const html = fixture('youtube-watch.html')
  const fetched: string[] = []
  const playerJson = /ytInitialPlayerResponse = (\{.*?\});<\/script>/s.exec(
    html,
  )?.[1]
  const window: Record<string, unknown> = options.withInitialResponse
    ? { ytInitialPlayerResponse: JSON.parse(playerJson ?? '{}') }
    : {}
  const document = {
    querySelector: () => null,
    querySelectorAll: () => [],
    documentElement: { lang: 'en' },
  }
  const location = new URL('https://www.youtube.com/watch?v=abcDEF12345')
  const fetchStub = async (input: string) => {
    fetched.push(String(input))
    const body = String(input).includes('/api/timedtext')
      ? options.timedtext
      : String(input).startsWith('https://www.youtube.com/watch')
        ? html
        : ''
    return {
      ok: true,
      status: 200,
      text: async () => body,
    }
  }
  const performance = { getEntriesByType: () => [] }
  const navigator = { language: 'en-US' }
  const run = new Function(
    'window',
    'document',
    'location',
    'fetch',
    'performance',
    'navigator',
    `return ${youtubeProbeExpression(options.language)}`,
  )
  const probe = (await run(
    window,
    document,
    location,
    fetchStub,
    performance,
    navigator,
  )) as YoutubeProbe
  return { probe, fetched }
}

describe('youtube transcripts', () => {
  it('recognizes watch, shorts and youtu.be URLs', () => {
    expect(isYoutubeWatchUrl('https://www.youtube.com/watch?v=abc')).toBe(true)
    expect(isYoutubeWatchUrl('https://youtu.be/abcDEF12345')).toBe(true)
    expect(
      isYoutubeWatchUrl('https://www.youtube.com/shorts/abcDEF12345'),
    ).toBe(true)
    expect(isYoutubeWatchUrl('https://www.youtube.com/@channel')).toBe(false)
  })

  it('reads captionTracks from the player response and fetches json3 in-page', async () => {
    const { probe, fetched } = await runProbe({
      withInitialResponse: true,
      timedtext: fixture('youtube-timedtext.json3'),
    })
    expect(probe.videoId).toBe('abcDEF12345')
    expect(probe.tracks.map((track) => track.lang)).toEqual(['en', 'de'])
    expect(probe.chosen).toEqual({
      lang: 'en',
      name: 'English (auto-generated)',
      kind: 'asr',
    })
    expect(fetched[0]).toContain('fmt=json3')
    const markdown = youtubeToMarkdown(probe)?.markdown ?? ''
    expect(markdown).toContain('# Building a Difference Engine')
    expect(markdown).toContain('Channel: Workshop Channel · Length: 12:34')
    expect(markdown).toContain(
      '## Transcript (English (auto-generated), auto-generated)',
    )
    expect(markdown).toContain(
      '[00:00] welcome back to the workshop today we assemble the first column each wheel holds one digit',
    )
  })

  it('picks the asked caption language, including a region tag', async () => {
    const { probe, fetched } = await runProbe({
      withInitialResponse: true,
      timedtext: fixture('youtube-timedtext.json3'),
      language: 'de-DE',
    })
    expect(probe.chosen).toEqual({ lang: 'de', name: 'German', kind: '' })
    expect(fetched[0]).toContain('lang=de')
  })

  it('recovers the player response from the watch page HTML', async () => {
    const { probe, fetched } = await runProbe({
      withInitialResponse: false,
      timedtext: fixture('youtube-timedtext.json3'),
    })
    expect(fetched[0]).toBe('https://www.youtube.com/watch?v=abcDEF12345')
    expect(probe.title).toBe('Building a Difference Engine')
    expect(youtubeToMarkdown(probe)).not.toBeNull()
  })

  it('reports no transcript when every caption request comes back empty', async () => {
    const { probe } = await runProbe({
      withInitialResponse: true,
      timedtext: '',
    })
    expect(probe.body).toBeUndefined()
    expect(probe.attempts.map((attempt) => attempt.label)).toContain(
      'caption-track',
    )
    expect(youtubeToMarkdown(probe)).toBeNull()
  })

  it('parses segments read from the transcript panel', () => {
    expect(
      parseTranscript(
        JSON.stringify({
          panel: [
            { t: '0:01', text: ' All right, so here we are ' },
            { t: '1:02:03', text: 'later' },
            { t: '', text: '' },
          ],
        }),
      ),
    ).toEqual([
      { startMs: 1000, text: 'All right, so here we are' },
      { startMs: 3_723_000, text: 'later' },
    ])
  })

  it('parses timedtext XML and get_transcript responses', () => {
    expect(
      parseTranscript(
        '<transcript><text start="1.5" dur="2">it&#39;s &amp; done</text></transcript>',
      ),
    ).toEqual([{ startMs: 1500, text: "it's & done" }])
    expect(
      parseTranscript(
        JSON.stringify({
          actions: [
            {
              x: {
                initialSegments: [
                  {
                    transcriptSegmentRenderer: {
                      startMs: '61000',
                      snippet: {
                        runs: [{ text: 'hello ' }, { text: 'there' }],
                      },
                    },
                  },
                ],
              },
            },
          ],
        }),
      ),
    ).toEqual([{ startMs: 61000, text: 'hello there' }])
  })
})

describe('github', () => {
  it('parses repo, issue and pull URLs and ignores site pages', () => {
    expect(parseGithubUrl('https://github.com/kepano/defuddle')).toEqual({
      kind: 'repo',
      owner: 'kepano',
      repo: 'defuddle',
    })
    expect(
      parseGithubUrl('https://github.com/kepano/defuddle/issues/12'),
    ).toMatchObject({ kind: 'issue', number: 12 })
    expect(
      parseGithubUrl('https://github.com/kepano/defuddle/pull/7/files'),
    ).toMatchObject({ kind: 'pull', number: 7 })
    expect(parseGithubUrl('https://github.com/settings/profile')).toBeNull()
    expect(
      parseGithubUrl('https://github.com/kepano/defuddle/blob/main/a.ts'),
    ).toBeNull()
  })

  it('formats a repository with its README and sends no credentials', async () => {
    const calls: string[] = []
    const fetcher: JsonFetcher = async (url) => {
      calls.push(url)
      if (url.endsWith('/readme'))
        return { status: 200, body: '# Defuddle\nGet the main content.' }
      return {
        status: 200,
        body: JSON.stringify({
          full_name: 'kepano/defuddle',
          description: 'Extract the main content',
          html_url: 'https://github.com/kepano/defuddle',
          homepage: null,
          stargazers_count: 5000,
          forks_count: 100,
          open_issues_count: 3,
          language: 'TypeScript',
          topics: ['markdown'],
          license: { spdx_id: 'MIT' },
          default_branch: 'main',
          pushed_at: '2026-11-20T00:00:00Z',
          archived: false,
          fork: false,
        }),
      }
    }
    const { extracted } = await readGithub(
      { kind: 'repo', owner: 'kepano', repo: 'defuddle' },
      fetcher,
    )
    expect(calls).toEqual([
      'https://api.github.com/repos/kepano/defuddle',
      'https://api.github.com/repos/kepano/defuddle/readme',
    ])
    expect(extracted?.markdown).toContain('Stars: 5000')
    expect(extracted?.markdown).toContain('License: MIT')
    expect(extracted?.markdown).toContain('## README')
  })

  it('says when the README could not be loaded, not that the repo has none', async () => {
    const fetcher: JsonFetcher = async (url) => {
      if (url.endsWith('/readme')) return { status: 403, body: '{}' }
      return {
        status: 200,
        body: JSON.stringify({
          full_name: 'kepano/defuddle',
          description: null,
          html_url: 'https://github.com/kepano/defuddle',
          homepage: null,
          stargazers_count: 1,
          forks_count: 1,
          open_issues_count: 0,
          language: null,
          license: null,
          default_branch: 'main',
          pushed_at: '2026-11-20T00:00:00Z',
          archived: false,
          fork: false,
        }),
      }
    }
    const { extracted } = await readGithub(
      { kind: 'repo', owner: 'kepano', repo: 'defuddle' },
      fetcher,
    )
    expect(extracted?.markdown).toContain('README could not be loaded')
    expect(extracted?.markdown).toContain('HTTP 403')
    expect(extracted?.markdown).not.toContain('No README available')
  })

  it('says when the comments could not be loaded instead of hiding them', async () => {
    const fetcher: JsonFetcher = async (url) => {
      if (url.includes('/comments'))
        return { status: 403, body: '{"message":"rate limit"}' }
      return {
        status: 200,
        body: JSON.stringify({
          title: 'Broken button',
          state: 'open',
          html_url: 'https://github.com/kepano/defuddle/issues/7',
          user: { login: 'ada' },
          body: 'It does not work.',
          labels: [],
          comments: 7,
          created_at: '2026-11-20T00:00:00Z',
          closed_at: null,
        }),
      }
    }
    const { extracted } = await readGithub(
      { kind: 'issue', owner: 'kepano', repo: 'defuddle', number: 7 },
      fetcher,
    )
    expect(extracted?.markdown).toContain('Comments (7)')
    expect(extracted?.markdown).toContain('Comments could not be loaded')
    expect(extracted?.markdown).toContain('HTTP 403')
  })

  it('returns null with the status when the API refuses (private or rate limited)', async () => {
    const result = await readGithub(
      { kind: 'issue', owner: 'a', repo: 'b', number: 1 },
      async () => ({ status: 404, body: '{}' }),
    )
    expect(result).toEqual({ extracted: null, status: 404 })
  })
})

function signals(overrides: Partial<PageSignals> = {}): PageSignals {
  return {
    url: 'https://example.com/post',
    title: 'Post',
    contentType: 'text/html',
    rootName: 'HTML',
    textLength: 20_000,
    textSample: 'A long article',
    matchedSelectors: [],
    signInVisible: false,
    notFreeJsonLd: false,
    feedLinks: [],
    ...overrides,
  }
}

/** What the page's own signals say, collected as in the browser; every element counts as visible. */
function wallsOf(url: string, body: string) {
  const { document } = parseHTML(`<html><body>${body}</body></html>`)
  Object.defineProperty(document.body, 'innerText', {
    value: document.body.textContent,
  })
  for (const element of document.querySelectorAll('*')) {
    Object.assign(element, { getClientRects: () => [{}] })
  }
  const collect = new Function(
    'document',
    'location',
    'getComputedStyle',
    `return ${pageSignalsExpression()}`,
  ) as (...args: unknown[]) => PageSignals
  return classifyWalls(
    collect(document, { href: url }, () => ({
      visibility: 'visible',
      display: 'block',
    })),
  )
}

describe('wall detection', () => {
  it('reads articles about signing in and pages that link back to it', () => {
    const article = 'Run this command to sign in to the registry. '
    expect(
      wallsOf('https://x.test/docs/cli/login', article.repeat(200)).blocked,
    ).toBeNull()
    expect(
      wallsOf('https://x.test/docs/cli/login', article.repeat(20)).blocked,
    ).toBeNull()
    expect(
      wallsOf('https://x.test/article?back=/login', 'A short note.').blocked,
    ).toBeNull()
  })

  it('tells a reCAPTCHA to solve from the invisible badge', () => {
    const page = (size: string) =>
      wallsOf(
        'https://x.test/contact',
        `<h1>Contact us</h1><iframe title="reCAPTCHA" src="https://www.google.com/recaptcha/api2/anchor?ar=1&amp;k=x&amp;size=${size}"></iframe>`,
      ).blocked
    expect(page('invisible')).toBeNull()
    expect(page('normal')).toBe('captcha')
  })

  it('still flags sign-in pages', () => {
    const password = '<form><input name="u"><input type="password"></form>'
    const terms = 'By going on you accept our terms. '.repeat(30)
    expect(wallsOf('https://x.test/orders', password).blocked).toBe('login')
    expect(wallsOf('https://x.test/login?next=/a', 'Go on').blocked).toBe(
      'login',
    )
    expect(wallsOf('https://x.test/#/login', 'Loading').blocked).toBe('login')
    expect(
      wallsOf('https://x.test/signin', `<input type="email">${terms}`).blocked,
    ).toBe('login')
  })

  it('reads account settings with a field for a new password', () => {
    const settings = (form: string) =>
      wallsOf(
        'https://x.test/settings',
        `<p>Signed in as Ann. Plan: Pro.</p><h2>Change password</h2><form>${form}</form>`,
      ).blocked
    expect(
      settings('<input type="password" placeholder="New password">'),
    ).toBeNull()
    expect(
      settings(
        '<label for="p">New password</label><input id="p" type="password">',
      ),
    ).toBeNull()
    expect(
      settings('<input type="password"><input type="password">'),
    ).toBeNull()
  })

  it('flags a Cloudflare challenge as a captcha', () => {
    expect(
      classifyWalls(signals({ title: 'Just a moment...', textLength: 200 }))
        .blocked,
    ).toBe('captcha')
  })

  it('flags a login redirect, but not a content page with a hidden login form', () => {
    expect(
      classifyWalls(signals({ url: 'https://x.com/i/flow/login' })).blocked,
    ).toBe('login')
    expect(
      classifyWalls(signals({ matchedSelectors: ['login-form'] })).blocked,
    ).toBeNull()
    expect(
      classifyWalls(
        signals({ matchedSelectors: ['login-form'], textLength: 900 }),
      ).blocked,
    ).toBe('login')
  })

  it('flags bot-protection block pages and JS challenge redirects', () => {
    expect(
      classifyWalls(
        signals({
          textSample:
            'reddit.com You\u2019ve been blocked by network security. If you think you\u2019ve been blocked by mistake, file a ticket below.',
          textLength: 180,
        }),
      ).blocked,
    ).toBe('captcha')
    expect(
      classifyWalls(
        signals({
          url: 'https://www.reddit.com/r/x/comments/abc/?solution=1&js_challenge=1&jsc_token=2',
        }),
      ).blocked,
    ).toBe('captcha')
    expect(
      classifyWalls(
        signals({
          textSample:
            'An essay on how you have been blocked by network security.',
          textLength: 40_000,
        }),
      ).blocked,
    ).toBeNull()
  })

  it('reports paywalls, consent banners and logged-out pages without blocking', () => {
    const report = classifyWalls(
      signals({
        notFreeJsonLd: true,
        matchedSelectors: ['consent-cmp'],
        signInVisible: true,
      }),
    )
    expect(report).toMatchObject({
      blocked: null,
      paywalled: true,
      consent: true,
      loggedOut: true,
    })
  })
})

describe('extractor registry', () => {
  it('routes GitHub to the server-side API before the page extractors', () => {
    expect(planRead('https://github.com/kepano/defuddle', 'auto')).toEqual({
      serverSide: ['github-api'],
      inPage: ['defuddle', 'readability', 'dom'],
    })
  })

  it('routes Reddit threads and YouTube watch pages to structured sources', () => {
    expect(
      planRead('https://old.reddit.com/r/x/comments/abc/t/', 'thread').inPage,
    ).toEqual(['reddit-json', 'defuddle', 'dom'])
    expect(
      planRead('https://www.youtube.com/watch?v=abc', 'transcript').inPage,
    ).toEqual(['youtube-transcript'])
    expect(
      planRead('https://www.youtube.com/watch?v=abc', 'article').inPage,
    ).toEqual(['defuddle', 'readability', 'dom'])
  })

  it('reads feeds first and honours raw mode', () => {
    expect(planRead('https://example.com/rss', 'auto', true).inPage[0]).toBe(
      'feed',
    )
    expect(planRead('https://example.com/rss', 'raw', true).inPage).toEqual([
      'dom',
    ])
  })
})

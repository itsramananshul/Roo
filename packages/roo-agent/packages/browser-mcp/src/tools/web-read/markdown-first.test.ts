import { describe, expect, it } from 'bun:test'
import {
  type FetchLike,
  findLlmsLink,
  llmsTxtCandidates,
  markdownSiblingUrl,
  tryMarkdownFirst,
} from './markdown-first'

type Site = Record<
  string,
  {
    type: string
    body: string
    bytes?: Uint8Array
    byAccept?: boolean
    finalUrl?: string
  }
>

function fakeFetch(site: Site, seen: string[] = []): FetchLike {
  return async (url, init) => {
    seen.push(url)
    const entry = site[url]
    const markdownAsked = /text\/markdown/.test(init.headers.Accept ?? '')
    if (!entry || (entry.byAccept && !markdownAsked)) {
      return {
        ok: false,
        status: 404,
        headers: { get: () => 'text/html' },
        text: async () => '<html>404</html>',
      }
    }
    return {
      ok: true,
      status: 200,
      ...(entry.finalUrl && { url: entry.finalUrl }),
      headers: { get: () => entry.type },
      text: async () =>
        entry.bytes ? new TextDecoder().decode(entry.bytes) : entry.body,
      arrayBuffer: async () => {
        const bytes = entry.bytes ?? new TextEncoder().encode(entry.body)
        const copy = new Uint8Array(bytes.byteLength)
        copy.set(bytes)
        return copy.buffer
      },
    }
  }
}

const PAGE = 'https://docs.test/guide/install'
const BODY = '# Install\n\nRun the installer, then sign in with your account.\n'

describe('markdown-first web_read', () => {
  it('derives sibling and llms.txt candidates', () => {
    expect(markdownSiblingUrl(new URL(PAGE))).toBe(
      'https://docs.test/guide/install.md',
    )
    expect(markdownSiblingUrl(new URL('https://docs.test/guide/'))).toBe(
      'https://docs.test/guide/index.md',
    )
    expect(markdownSiblingUrl(new URL('https://docs.test/a.md'))).toBeNull()
    expect(
      markdownSiblingUrl(new URL('https://docs.test/api?version=1')),
    ).toBeNull()
    expect(llmsTxtCandidates(new URL('https://docs.test/a/b/page'), 4)).toEqual(
      [
        'https://docs.test/a/b/llms.txt',
        'https://docs.test/a/llms.txt',
        'https://docs.test/llms.txt',
      ],
    )
  })

  it('uses content negotiation first', async () => {
    const result = await tryMarkdownFirst(PAGE, {
      fetchImpl: fakeFetch({
        [PAGE]: { type: 'text/markdown; charset=utf-8', body: BODY },
      }),
    })
    expect(result.extracted?.extractor).toBe('markdown:accept')
    expect(result.extracted?.title).toBe('Install')
    expect(result.sourceUrl).toBe(PAGE)
  })

  it('does not return markdown from a different address after a redirect', async () => {
    const result = await tryMarkdownFirst('https://docs.test/orders', {
      fetchImpl: fakeFetch({
        'https://docs.test/orders': {
          type: 'text/markdown; charset=utf-8',
          body: '# Sign in\n\nEnter your e-mail address to see your orders.\n',
          finalUrl: 'https://docs.test/login',
        },
      }),
    })
    expect(result.extracted).toBeUndefined()
    expect(result.sourceUrl).toBeUndefined()
  })

  it('still accepts a trailing-slash redirect of the same page', async () => {
    const result = await tryMarkdownFirst('https://docs.test/guide/install', {
      fetchImpl: fakeFetch({
        'https://docs.test/guide/install': {
          type: 'text/markdown; charset=utf-8',
          body: BODY,
          finalUrl: `${PAGE}/`,
        },
      }),
    })
    expect(result.extracted?.extractor).toBe('markdown:accept')
  })

  it('decodes markdown in the charset its content type names', async () => {
    const body =
      '# Notes\n\nCafé crème 3 €, served with fresh bread every morning.\n'
    const bytes = Uint8Array.from(
      Array.from(body, (char) => (char === '€' ? 0x80 : char.charCodeAt(0))),
    )
    const result = await tryMarkdownFirst(PAGE, {
      fetchImpl: fakeFetch({
        [`${PAGE}.md`]: {
          type: 'text/markdown; charset=windows-1252',
          body,
          bytes,
        },
      }),
    })
    expect(result.extracted?.markdown).toContain('Café crème 3 €')
  })

  it('falls back to <url>.md and ignores HTML served as markdown', async () => {
    const result = await tryMarkdownFirst(PAGE, {
      fetchImpl: fakeFetch({
        [PAGE]: { type: 'text/markdown', body: '<!doctype html><html></html>' },
        [`${PAGE}.md`]: { type: 'text/plain', body: BODY },
      }),
    })
    expect(result.extracted?.extractor).toBe('markdown:sibling')
    expect(result.sourceUrl).toBe(`${PAGE}.md`)
  })

  it('does not substitute a query-less sibling for a page with a query', async () => {
    const result = await tryMarkdownFirst('https://docs.test/api?version=1', {
      fetchImpl: fakeFetch({
        'https://docs.test/api?version=1': {
          type: 'text/html',
          body: '<html><body>API version 1</body></html>',
        },
        'https://docs.test/api.md': {
          type: 'text/markdown',
          body: '# API version 3\n\nThis describes version 3 of the API with details.\n',
        },
      }),
    })
    expect(result.extracted).toBeUndefined()
  })

  it('does not match an llms.txt link that drops the query', () => {
    const llms = '[API v3](https://docs.test/api.md)'
    expect(
      findLlmsLink(
        llms,
        'https://docs.test/llms.txt',
        'https://docs.test/api?version=1',
      ),
    ).toBeNull()
    expect(
      findLlmsLink(
        '[API v1](https://docs.test/api.md?version=1)',
        'https://docs.test/llms.txt',
        'https://docs.test/api?version=1',
      ),
    ).toBe('https://docs.test/api.md?version=1')
  })

  it('follows the nearest llms.txt link to this page', async () => {
    const llms =
      '# Docs\n\n- [Install](/guide/install.md): how to install\n- [Other](/x.md)\n'
    const linked = { ...fakeFetch({}) }
    void linked
    const result = await tryMarkdownFirst('https://docs.test/guide/install/', {
      fetchImpl: fakeFetch({
        'https://docs.test/llms.txt': { type: 'text/plain', body: llms },
        'https://docs.test/guide/install.md': {
          type: 'text/markdown',
          body: BODY,
        },
      }),
    })
    expect(result.extracted?.extractor).toBe('markdown:llms.txt')
    expect(result.llmsTxt).toBe('https://docs.test/llms.txt')
  })

  it('reports an llms.txt that does not list the page, and nothing otherwise', async () => {
    const result = await tryMarkdownFirst(PAGE, {
      fetchImpl: fakeFetch({
        'https://docs.test/llms.txt': {
          type: 'text/plain',
          body: '# Site\n\n- [Home](/index.md): the home page of this site\n',
        },
      }),
    })
    expect(result.extracted).toBeUndefined()
    expect(result.llmsTxt).toBe('https://docs.test/llms.txt')
    const none = await tryMarkdownFirst(PAGE, { fetchImpl: fakeFetch({}) })
    expect(none.extracted).toBeUndefined()
    expect(none.llmsTxt).toBeUndefined()
  })

  it('matches llms.txt links regardless of .md, index and trailing slash', () => {
    expect(
      findLlmsLink(
        '[a](https://docs.test/guide/install.md)',
        'https://docs.test/llms.txt',
        'https://docs.test/guide/install/',
      ),
    ).toBe('https://docs.test/guide/install.md')
    expect(
      findLlmsLink('[a](/other.md)', 'https://docs.test/llms.txt', PAGE),
    ).toBeNull()
  })
})

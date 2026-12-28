import { describe, expect, it } from 'bun:test'
import type { BrowserSession } from '@roo/browser-core/core/session'
import {
  BrowserUnavailableError,
  htmlToText,
  readPageText,
  SelectorNotFoundError,
} from '../../../src/lib/watches/page-text'
import { normalizeText } from '../../../src/lib/watches/text-diff'
import { reserveWatchLoopbackPort } from '../../../src/lib/watches/watch-input'

const HTML = `<!doctype html><html><head><title>T</title><style>.x{}</style></head>
<body><h1>Title</h1><script>var secret = 1</script>
<div id="price">Price: <b>$10</b> &amp; tax</div><p>Other &#39;text&#39;</p></body></html>`

describe('htmlToText', () => {
  it('extracts visible body text, skipping scripts and styles', async () => {
    const text = normalizeText(await htmlToText(HTML))
    expect(text).toBe("Title\nPrice: $10 & tax\nOther 'text'")
  })

  it('extracts only the selector', async () => {
    expect(normalizeText(await htmlToText(HTML, '#price'))).toBe(
      'Price: $10 & tax',
    )
  })

  it('reports a selector that matches nothing', async () => {
    await expect(htmlToText(HTML, '#missing')).rejects.toBeInstanceOf(
      SelectorNotFoundError,
    )
  })
})

describe('readPageText', () => {
  it('falls back to fetch when there is no browser', async () => {
    const fetchImpl = (async () =>
      new Response(HTML, {
        headers: { 'content-type': 'text/html; charset=utf-8' },
      })) as unknown as typeof fetch
    const result = await readPageText({
      url: 'https://example.com',
      selector: '#price',
      browserSession: null,
      fetchImpl,
    })
    expect(result.source).toBe('fetch')
    expect(normalizeText(result.text)).toBe('Price: $10 & tax')
  })

  it('surfaces HTTP failures', async () => {
    const fetchImpl = (async () =>
      new Response('nope', { status: 503 })) as unknown as typeof fetch
    await expect(
      readPageText({ url: 'https://example.com', fetchImpl }),
    ).rejects.toThrow('HTTP 503')
  })
})

describe('readPageText when the browser cannot open a tab', () => {
  const window = { windowId: 1, windowType: 'normal', browserProfileId: 'P' }
  const newPage = async () => {
    throw new Error('No browser window available')
  }
  const cases: Array<[string, object]> = [
    ['it is disconnected', { isConnected: () => false }],
    ['no window is open', { windows: { list: async () => [] } }],
    [
      'only a private window is open',
      {
        windows: {
          list: async () => [{ ...window, browserProfileId: undefined }],
        },
      },
    ],
    ['the window closes meanwhile', {}],
  ]

  it.each(cases)(
    'does not download the page signed out: %s',
    async (_, state) => {
      let fetched = false
      const reading = readPageText({
        url: 'https://example.com',
        browserSession: {
          isConnected: () => true,
          windows: { list: async () => [window] },
          pages: { newPage },
          ...state,
        } as unknown as BrowserSession,
        fetchImpl: (async () => {
          fetched = true
          return new Response('Sign in')
        }) as unknown as typeof fetch,
      })
      await expect(reading).rejects.toBeInstanceOf(BrowserUnavailableError)
      expect(fetched).toBe(false)
    },
  )
})

describe('readPageText in the browser', () => {
  /** A browser whose tab ends up showing `href` with `text` after goto. */
  function browserShowing(
    href: string,
    text: string | (() => string),
    status = 200,
    options: {
      goto?: (url: string, opts?: { signal?: AbortSignal }) => Promise<unknown>
      page?: Record<string, unknown>
      session?: Record<string, unknown>
      protocol?: Record<string, unknown>
      beforeEvaluate?: () => void
      document?: Record<string, unknown>
      fetch?: typeof fetch
    } = {},
  ) {
    const closed: number[] = []
    const openedIn: unknown[] = []
    const session = {
      ...(options.session ?? {}),
      ...(options.protocol ? { protocol: options.protocol } : {}),
      isConnected: () => true,
      windows: {
        list: async () => [
          // A private window, used last: it has no profile id.
          { windowId: 2, windowType: 'normal', browserContextId: 'Default' },
          { windowId: 3, windowType: 'popup', browserProfileId: 'P' },
          { windowId: 1, windowType: 'normal', browserProfileId: 'P' },
        ],
      },
      nav: () => ({
        goto: options.goto ?? (async () => ({ complete: true })),
      }),
      pages: {
        newPage: async (_url: string, opts: { windowId?: number }) => {
          openedIn.push(opts.windowId)
          return 7
        },
        close: async (id: number) => {
          closed.push(id)
        },
        getInfo: (id: number) =>
          id === 7 ? { pageId: 7, tabId: 70, targetId: 'target-7' } : undefined,
        getInfoByTarget: (targetId: string) =>
          targetId === 'target-7'
            ? { pageId: 7, tabId: 70, targetId: 'target-7' }
            : undefined,
        getSession: async () => ({
          session: {
            ...(options.page ? { Page: options.page } : {}),
            Runtime: {
              evaluate: async ({ expression }: { expression: string }) => {
                options.beforeEvaluate?.()
                const value = await new Function(
                  'document',
                  'location',
                  'performance',
                  'fetch',
                  `return ${expression}`,
                )(
                  options.document ?? {
                    body: {
                      innerText: typeof text === 'string' ? text : text(),
                    },
                  },
                  { href },
                  { getEntriesByType: () => [{ responseStatus: status }] },
                  options.fetch ?? fetch,
                )
                return { result: { value } }
              },
            },
          },
        }),
      },
    } as unknown as BrowserSession
    return { session, closed, openedIn }
  }

  const sleep = async () => {}

  /** A page that shows each text from the given time (ms) after it loaded. */
  function pageOverTime(texts: Array<[from: number, text: string]>) {
    let now = 0
    const { session } = browserShowing(
      'https://example.com/',
      () => texts.findLast(([from]) => from <= now)?.[1] ?? '',
    )
    const read = async (lastText?: string) => {
      const { text } = await readPageText({
        url: 'https://example.com',
        browserSession: session,
        isUnchanged: (current) => current === lastText,
        sleep: async (ms) => {
          now += ms
        },
      })
      return { text, took: now }
    }
    return { read }
  }

  it('reads the page the tab shows', async () => {
    const { session, closed } = browserShowing('https://example.com/', 'Hello')
    const result = await readPageText({
      url: 'https://example.com',
      browserSession: session,
      sleep,
    })
    expect(result).toEqual({ text: 'Hello', source: 'browser' })
    expect(closed).toEqual([7])
  })

  it('reports a sign-in page as signed out instead of returning its text', async () => {
    const password = {
      getClientRects: () => [{}],
      closest: () => null,
      getAttribute: () => null,
    }
    const document = {
      body: { innerText: 'Sign in\nEnter your password' },
      querySelectorAll: (selector: string) =>
        selector === 'input[type="password"]' ? [password] : [],
    }
    const { session, closed } = browserShowing(
      'https://example.com/login',
      'Sign in Enter your password',
      200,
      { document },
    )
    await expect(
      readPageText({
        url: 'https://example.com/orders',
        browserSession: session,
        sleep,
      }),
    ).rejects.toThrow('You need to sign in again')
    expect(closed).toEqual([7])
  })

  describe('a page with a sign-in box', () => {
    const form = 'Email Password Sign in'
    const content = 'News of the day. '.repeat(60)
    const read = (page: {
      url: string
      shown?: string
      text: string
      selector?: string
      selected?: { innerText: string; contains?: () => boolean }
      isSamePage?: (text: string) => boolean
    }) => {
      const password = {
        getClientRects: () => [{}],
        closest: (selector: string) =>
          selector === 'form'
            ? { innerText: form, querySelectorAll: () => [password] }
            : null,
        getAttribute: () => null,
      }
      const document = {
        body: { innerText: page.text },
        querySelectorAll: (selector: string) =>
          selector === 'input[type="password"]'
            ? [password]
            : selector === page.selector && page.selected
              ? [page.selected]
              : [],
      }
      const { session } = browserShowing(page.shown ?? page.url, '', 200, {
        document,
      })
      return readPageText({
        url: page.url,
        selector: page.selector,
        isSamePage: page.isSamePage,
        browserSession: session,
        sleep,
      })
    }
    const url = 'https://example.com/news'
    const signedOut = 'You need to sign in again'

    it('is read when the box sits next to its content', async () => {
      const text = `${form}\n${content}`
      expect((await read({ url, text })).text).toBe(text)
    })

    it('is read when the selector finds its part', async () => {
      const selected = { innerText: '$10', contains: () => false }
      const text = `${form} $10`
      expect(
        (await read({ url, text, selector: '#price', selected })).text,
      ).toBe('$10')
    })

    it('is read when it is the short page of the last check', async () => {
      const text = `Status: ok\n${form}`
      expect((await read({ url, text, isSamePage: () => true })).text).toBe(
        text,
      )
    })

    it('is read when the sign-in page itself is watched', async () => {
      const login = 'https://example.com/login'
      expect((await read({ url: login, text: form })).text).toBe(form)
    })

    it('is signed out when the form is all there is', async () => {
      await expect(read({ url, text: form })).rejects.toThrow(signedOut)
      const selected = { innerText: form, contains: () => true }
      await expect(
        read({ url, text: form, selector: 'main', selected }),
      ).rejects.toThrow(signedOut)
    })

    it('is signed out when the site sent it to its sign-in address', async () => {
      await expect(
        read({
          url,
          shown: 'https://example.com/login?next=/news',
          text: `${form}\n${content}`,
        }),
      ).rejects.toThrow(signedOut)
    })
  })

  describe('a sign-in page that asks for the email first', () => {
    const read = (url: string, shown: string, text = 'Email Continue') =>
      readPageText({
        url,
        browserSession: browserShowing(shown, text).session,
        sleep,
      })
    const watched = 'https://example.com/orders'

    it.each([
      '/u/login/identifier?state=abc',
      '/users/sign_in',
      '/account/login?next=/orders',
      '/en/login',
      '/login.php',
      '/ap/signin?openid.mode=checkid_setup',
      '/anmelden',
      '/connexion',
      '/de/kunden/einloggen/',
      '/iniciar-sesion',
      '/auth/log_in#email',
    ])('is no page text when the site sent the watch to %s', async (path) => {
      await expect(read(watched, `https://example.com${path}`)).rejects.toThrow(
        'You need to sign in again',
      )
    })

    it.each([
      // The address as it was asked for, or only written differently.
      ['/en/login', '/en/login', 'Email Continue'],
      ['/en/login', '/en/login/?lang=en', 'Email Continue'],
      // News about logins, also when the site moved it.
      ['/news/login-rules', '/news/login-rules', 'New login rules'],
      ['/a/123', '/news/how-to-login-safely', 'How to log in safely'],
      ['/a/123', '/topics/login/five-tips-for-2026', 'Five tips'],
      ['/a/123', '/blog/signing-in', 'Signing in'],
      ['/orders', '/orders/open?from=login', 'Two orders'],
      ['/orders', '/orders/open#/login', 'Two orders'],
      ['/a/123', '/help/login', 'How our login works.\n'.repeat(200).trim()],
    ])('reads %s shown at %s', async (url, shown, text) => {
      const page = await read(
        `https://example.com${url}`,
        `https://example.com${shown}`,
        text,
      )
      expect(page.text).toBe(text)
    })
  })

  it('opens its tab in a normal window when a private one was used last', async () => {
    const { session, openedIn } = browserShowing('https://example.com/', 'Hi')
    await readPageText({
      url: 'https://example.com',
      browserSession: session,
      sleep,
    })
    expect(openedIn).toEqual([1])
  })

  it('reads a link that downloads as a file without saving another copy', async () => {
    const behaviors: string[] = []
    const canceled: string[] = []
    const listeners = new Set<(event: Record<string, unknown>) => void>()
    let begin: ((event: Record<string, unknown>) => void) | undefined
    const protocol = {
      Browser: {
        setDownloadBehavior: async ({
          behavior,
        }: {
          behavior: string
          eventsEnabled?: boolean
        }) => {
          behaviors.push(behavior)
        },
        cancelDownload: async ({ guid }: { guid: string }) => {
          canceled.push(guid)
        },
        on: (event: string, handler: (event: never) => void) => {
          if (event === 'downloadWillBegin') {
            listeners.add(handler as (event: Record<string, unknown>) => void)
            begin = handler as (event: Record<string, unknown>) => void
            return () =>
              listeners.delete(
                handler as (event: Record<string, unknown>) => void,
              )
          }
          return () => {}
        },
      },
    }
    const { session, closed } = browserShowing(
      'https://example.com/data.csv',
      '',
      200,
      {
        protocol,
        goto: async () => {
          begin?.({ guid: 'g1', frameId: 'target-7' })
          return {
            complete: true,
            download: true,
            url: 'https://example.com/data.csv',
          }
        },
      },
    )
    const result = await readPageText({
      url: 'https://example.com/data.csv',
      browserSession: session,
      fetchImpl: (async () =>
        new Response('name,price\nA,10', {
          headers: { 'content-type': 'text/csv' },
        })) as unknown as typeof fetch,
      sleep,
    })
    expect(result).toEqual({ text: 'name,price\nA,10', source: 'browser' })
    expect(behaviors).toEqual(['default'])
    expect(canceled).toEqual(['g1'])
    expect(closed).toEqual([7])
  })

  function pdfWithText(text: string): Uint8Array {
    const stream = `BT /F1 18 Tf 20 100 Td (${text}) Tj ET`
    const objects = [
      '<< /Type /Catalog /Pages 2 0 R >>',
      '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
      '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
      `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
      '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    ]
    let body = '%PDF-1.4\n'
    const offsets: number[] = []
    objects.forEach((object, index) => {
      offsets.push(body.length)
      body += `${index + 1} 0 obj\n${object}\nendobj\n`
    })
    const xref = body.length
    body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`
    for (const offset of offsets) {
      body += `${String(offset).padStart(10, '0')} 00000 n \n`
    }
    body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`
    return new TextEncoder().encode(body)
  }

  it('reads the text of a watched PDF instead of an empty page', async () => {
    let pdf = pdfWithText('Price 10')
    const { session } = browserShowing(
      'https://example.com/file.pdf',
      '',
      200,
      {
        fetch: (async () =>
          new Response(pdf, {
            headers: { 'content-type': 'application/pdf' },
          })) as unknown as typeof fetch,
      },
    )
    const first = await readPageText({
      url: 'https://example.com/file.pdf',
      browserSession: session,
      sleep,
    })
    expect(normalizeText(first.text)).toBe('Price 10')

    pdf = pdfWithText('Price 99')
    const second = await readPageText({
      url: 'https://example.com/file.pdf',
      browserSession: session,
      sleep,
    })
    expect(normalizeText(second.text)).toBe('Price 99')
  })

  it('reads text inside open shadow roots, with and without a selector', async () => {
    const shadowDocument = (price: string) => {
      const span = {
        nodeType: 1,
        tagName: 'SPAN',
        innerText: `Price ${price}`,
        childNodes: [{ nodeType: 3, textContent: `Price ${price}` }],
        querySelectorAll: () => [],
      }
      const shadowRoot = {
        childNodes: [span],
        querySelectorAll: (selector: string) =>
          selector === '#price' ? [span] : [],
      }
      const host = {
        nodeType: 1,
        tagName: 'PRICE-BOX',
        shadowRoot,
        querySelectorAll: () => [],
      }
      return {
        body: { innerText: '' },
        querySelectorAll: (selector: string) =>
          selector === '*' ? [host] : [],
      }
    }
    const whole = browserShowing('https://example.com/', '', 200, {
      document: shadowDocument('10'),
    })
    const wholeResult = await readPageText({
      url: 'https://example.com',
      browserSession: whole.session,
      sleep,
    })
    expect(normalizeText(wholeResult.text)).toBe('Price 10')

    const part = browserShowing('https://example.com/', '', 200, {
      document: shadowDocument('99'),
    })
    const partResult = await readPageText({
      url: 'https://example.com',
      selector: '#price',
      browserSession: part.session,
      sleep,
    })
    expect(normalizeText(partResult.text)).toBe('Price 99')
  })

  /** A page with a price in the page itself, and a same-origin frame. */
  function framedDocument(framePrice: string) {
    const element = (text: string) => ({
      innerText: text,
      textContent: text,
      querySelectorAll: () => [],
    })
    const shadowHost = (text: string) => ({
      shadowRoot: {
        childNodes: [{ nodeType: 3, textContent: text }],
        querySelectorAll: () => [],
      },
    })
    const frame = {
      contentDocument: {
        body: { innerText: `Ad ${framePrice}` },
        querySelectorAll: (selector: string) => {
          if (selector === '#price') return [element(`Price ${framePrice}`)]
          return selector === '*' ? [shadowHost(`Offer ${framePrice}`)] : []
        },
      },
    }
    return {
      body: { innerText: 'Shop' },
      querySelectorAll: (selector: string) => {
        if (selector === 'iframe, frame') return [frame]
        return selector === '*' ? [shadowHost('In stock')] : []
      },
    }
  }

  async function readFramed(framePrice: string, selector?: string) {
    const { session } = browserShowing('https://example.com/', '', 200, {
      document: framedDocument(framePrice),
    })
    const result = await readPageText({
      url: 'https://example.com',
      selector,
      browserSession: session,
      sleep,
    })
    return result.text
  }

  it('leaves frames out of a watch on the whole page', async () => {
    expect(await readFramed('10')).toBe('Shop\n\nIn stock')
    expect(await readFramed('99')).toBe('Shop\n\nIn stock')
  })

  it('finds a selector inside a same-origin frame', async () => {
    expect(await readFramed('10', '#price')).toBe('Price 10')
    expect(await readFramed('99', '#price')).toBe('Price 99')
  })

  it('refuses a page that redirects to Roo itself', async () => {
    const port = 59731
    reserveWatchLoopbackPort(port)
    const self = `http://127.0.0.1:${port}/memory`
    const fromLocation = browserShowing(self, '{"memory":"private note"}')
    await expect(
      readPageText({
        url: 'https://example.com',
        browserSession: fromLocation.session,
        sleep,
      }),
    ).rejects.toThrow('redirected to Roo itself')
    expect(fromLocation.closed).toEqual([7])

    const fromLoad = browserShowing(
      'https://example.com/',
      '{"memory":"private note"}',
      200,
      {
        goto: async () => ({ complete: true, url: self }),
      },
    )
    await expect(
      readPageText({
        url: 'https://example.com',
        browserSession: fromLoad.session,
        sleep,
      }),
    ).rejects.toThrow('redirected to Roo itself')
    expect(fromLoad.closed).toEqual([7])
  })

  it('closes a message box on the page so its text can be read', async () => {
    let dialog: { type: string } | undefined = { type: 'alert' }
    const listeners = new Set<(dialog: { type: string }) => void>()
    const pageUi = {
      pendingDialog: () => dialog,
      onDialog: (
        _pageId: number,
        listener: (dialog: { type: string }) => void,
      ) => {
        listeners.add(listener)
        if (dialog) listener(dialog)
        return () => listeners.delete(listener)
      },
      clearDialog: () => {
        dialog = undefined
      },
    }
    let dismissed = false
    const accepts: boolean[] = []
    const { session, closed } = browserShowing(
      'https://example.com/',
      'Welcome',
      200,
      {
        goto: async () => ({
          complete: false,
          dialog: true,
          url: 'https://example.com/',
        }),
        page: {
          handleJavaScriptDialog: async ({ accept }: { accept: boolean }) => {
            accepts.push(accept)
            dismissed = true
          },
        },
        session: { pageUi },
        beforeEvaluate: () => {
          if (!dismissed) throw new Error('the page is frozen by a dialog')
        },
      },
    )
    const result = await readPageText({
      url: 'https://example.com',
      browserSession: session,
      sleep,
    })
    expect(result.text).toBe('Welcome')
    expect(accepts).toEqual([true])
    expect(listeners.size).toBe(0)
    expect(closed).toEqual([7])
  })

  it('waits while the page is still loading instead of reading it half-loaded', async () => {
    let text = 'Line one'
    let release = () => {}
    const loaded = new Promise<void>((resolve) => {
      release = () => {
        text = 'Line one\nLine two'
        resolve()
      }
    })
    const { session, closed } = browserShowing(
      'https://example.com/',
      () => text,
      200,
      {
        goto: async (_url, opts) => {
          if (!opts?.signal) {
            return { complete: false, readyState: 'loading', url: href }
          }
          await loaded
          return { complete: true, readyState: 'complete', url: href }
        },
      },
    )
    const href = 'https://example.com/'
    let settled = false
    const reading = readPageText({
      url: 'https://example.com',
      browserSession: session,
      signal: new AbortController().signal,
      sleep,
    }).then((result) => {
      settled = true
      return result
    })
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(settled).toBe(false)
    release()
    expect((await reading).text).toBe('Line one\nLine two')
    expect(closed).toEqual([7])
  })

  it.each([
    ['chrome-error://chromewebdata/', 'No internet'],
    ['about:blank', ''],
  ])('fails instead of returning the text of %s', async (href, text) => {
    const { session, closed } = browserShowing(href, text)
    await expect(
      readPageText({
        url: 'https://example.com',
        browserSession: session,
        sleep,
      }),
    ).rejects.toThrow('The page could not be loaded')
    expect(closed).toEqual([7])
  })

  it("fails instead of returning a site's error page", async () => {
    const { session, closed } = browserShowing(
      'https://example.com/',
      '502 Bad Gateway',
      502,
    )
    await expect(
      readPageText({
        url: 'https://example.com',
        browserSession: session,
        sleep,
      }),
    ).rejects.toThrow('The page answered HTTP 502')
    expect(closed).toEqual([7])
  })

  it.each([1_000, 2_000, 5_000])(
    'waits for content that comes %i ms after loading',
    async (delay) => {
      const texts: Array<[number, string]> = [
        [0, 'Loading...'],
        [delay, 'Price 10'],
      ]
      const first = await pageOverTime(texts).read()
      expect(first.text).toBe('Price 10')
      const later = await pageOverTime(texts).read('Price 10')
      expect(later.text).toBe('Price 10')
      // An earlier check may have kept the placeholder.
      if (delay <= 2_000) {
        const after = await pageOverTime(texts).read('Loading...')
        expect(after.text).toBe('Price 10')
      }
    },
  )

  it('is done sooner with a page that has not changed', async () => {
    const same = await pageOverTime([[0, 'Price 10']]).read('Price 10')
    const changed = await pageOverTime([[0, 'Price 12']]).read('Price 10')
    expect(changed.text).toBe('Price 12')
    expect(same.took).toBeLessThan(changed.took)
  })

  it('reads a page that never stops changing', async () => {
    const clock = Array.from({ length: 200 }, (_, tick): [number, string] => [
      tick * 500,
      `Tick ${tick}`,
    ])
    expect((await pageOverTime(clock).read()).text).toBe('Tick 60')
  })
})

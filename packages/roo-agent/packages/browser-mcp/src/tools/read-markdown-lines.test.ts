import { describe, expect, it } from 'bun:test'
import { buildContentMarkdownExpression } from '@roo/browser-core/content-markdown'
import { DOMParser, parseHTML } from 'linkedom'
import { getPageHtml } from './web-read/page-access'

const DISPLAY: Record<string, string> = {
  BODY: 'block',
  DIV: 'block',
  SECTION: 'block',
  UL: 'block',
  LI: 'list-item',
  H3: 'block',
  P: 'block',
  BLOCKQUOTE: 'block',
  TABLE: 'table',
  TBODY: 'table-row-group',
  TR: 'table-row',
  TD: 'table-cell',
}

/** Runs the in-page walker as the read tool does, with the browser's default displays. */
function read(body: string, includeLinks = true): string {
  const { document } = parseHTML(`<html><body>${body}</body></html>`)
  const getComputedStyle = (el: HTMLElement) => ({
    display: el.style.display || DISPLAY[el.tagName] || 'inline',
    visibility: 'visible',
  })
  return new Function(
    'document',
    'window',
    'getComputedStyle',
    `return ${buildContentMarkdownExpression({ includeLinks })}`,
  )(document, { innerHeight: 800, innerWidth: 1200 }, getComputedStyle)
}

/** Runs the in-page walker with a viewport, putting elements marked data-far far below it. */
function readInViewport(body: string): string {
  const { document } = parseHTML(`<html><body>${body}</body></html>`)
  const getComputedStyle = (el: HTMLElement) => ({
    display: el.style.display || DISPLAY[el.tagName] || 'inline',
    visibility: 'visible',
  })
  for (const el of document.querySelectorAll('*')) {
    Object.assign(el, {
      getBoundingClientRect: () =>
        el.hasAttribute('data-far')
          ? {
              top: 5100,
              bottom: 5120,
              left: 0,
              right: 100,
              width: 100,
              height: 20,
            }
          : el.hasAttribute('data-zero')
            ? { top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0 }
            : {
                top: 10,
                bottom: 30,
                left: 0,
                right: 100,
                width: 100,
                height: 20,
              },
    })
  }
  return new Function(
    'document',
    'window',
    'getComputedStyle',
    `return ${buildContentMarkdownExpression({ viewportOnly: true })}`,
  )(document, { innerHeight: 800, innerWidth: 1200 }, getComputedStyle)
}

describe('page markdown keeps separate things apart', () => {
  it('puts neighbouring blocks on their own lines', () => {
    expect(
      read(
        '<div class=card><div>Kettle</div><div>$10</div><div>5 left</div></div><div class=card><div>Toaster</div><div>$39</div><div>20 left</div></div>',
      ),
    ).toBe('Kettle\n$10\n5 left\nToaster\n$39\n20 left')
    expect(
      read(
        '<div>\n  <div>Kettle</div>\n  <div>\n    $10\n  </div>\n</div>\ntext',
      ),
    ).toBe('Kettle\n$10\ntext')
  })

  it('leaves inline text on one line', () => {
    expect(read('<div>Price <span>$</span><span>10</span></div>')).toBe(
      'Price $10',
    )
  })

  it('leaves out text in blocks and links far below the viewport', () => {
    expect(
      readInViewport(
        '<div>Top line on screen</div><div style="height:5000px"></div><div data-far>Far below text</div><p data-far>Far below paragraph</p><a data-far href="https://a.test/">Far below link</a>',
      ),
    ).toBe('Top line on screen')
  })

  it('keeps visible text inside a zero-size wrapper in viewportOnly reads', () => {
    expect(
      readInViewport(
        '<div data-zero><span>Visible text</span></div><div data-far>Far below</div>',
      ),
    ).toBe('Visible text')
  })

  it('keeps a table caption', () => {
    expect(
      read(
        '<table><caption>Prices in thousands of euros, 2024</caption><tr><th>Item</th><th>Price</th></tr><tr><td>Flat</td><td>300</td></tr></table>',
      ),
    ).toBe(
      'Prices in thousands of euros, 2024\n\n| Item | Price |\n| --- | --- |\n| Flat | 300 |',
    )
  })

  it('separates the cells of a nested table', () => {
    expect(
      read(
        '<table><tr><td><table><tr><td>Rooms</td><td>12</td><td>34</td></tr><tr><td>Beds</td><td>5</td><td>6</td></tr></table></td></tr></table>',
      ),
    ).toContain('| Rooms 12 34 Beds 5 6 |')
  })

  it('separates blocks inside cells, headings and links', () => {
    expect(
      read(
        '<table><tr><td><div>12</div><div>34</div></td><td>5</td></tr></table>',
      ),
    ).toContain('| 12 34 | 5 |')
    expect(read('<h3><div>12</div><div>34</div></h3>')).toBe('### 12 34')
    expect(
      read(
        '<a href="https://a.test/1"><div>Kettle</div><div>$10</div></a><a href="https://a.test/2"><div>5 left</div></a>',
        false,
      ),
    ).toBe('Kettle $10\n5 left')
  })

  it('keeps line breaks inside code blocks', () => {
    expect(
      read(
        '<pre><code><span class="token-line">npm install foo<br></span><span class="token-line">cd foo<br></span><span class="token-line">npm start<br></span></code></pre>',
      ),
    ).toBe('```\nnpm install foo\ncd foo\nnpm start\n```')
    expect(
      read('<pre><code><div>line one</div><div>line two</div></code></pre>'),
    ).toBe('```\nline one\nline two\n```')
    // A page that shows its lines in a grid does not show the text between them.
    const line = (text: string) => `<span style="display:block">${text}</span>`
    const lines = `${line('one')}\n${line('')}\n${line('two')}`
    expect(read(`<pre><code style="display:grid">${lines}</code></pre>`)).toBe(
      '```\none\ntwo\n```',
    )
  })

  it('keeps headings whose text is in a button', () => {
    expect(
      read(
        '<h3><button aria-expanded="true">Can I return a used item?</button></h3><div><p>No.</p></div><h3><button aria-expanded="true">Do you ship abroad?</button></h3><div><p>Yes, over $50.</p></div>',
      ),
    ).toBe(
      '### Can I return a used item?\n\nNo.\n\n### Do you ship abroad?\n\nYes, over $50.',
    )
  })

  it('keeps structure on XHTML pages and skips SVG icon styles', () => {
    const parsed = new DOMParser().parseFromString(
      '<html xmlns="http://www.w3.org/1999/xhtml"><body><h1>Big title</h1><table><tr><td>12</td><td>34</td></tr></table><p>one</p><p>two</p><svg xmlns="http://www.w3.org/2000/svg"><style>.cls-1{fill:#f00}</style><title>close icon</title><path d="M0 0"/></svg></body></html>',
      'application/xhtml+xml' as 'text/html',
    ) as unknown as {
      documentElement: Element
      querySelector: (selector: string) => Element | null
    }
    const document = {
      body: parsed.documentElement.querySelector('body'),
      querySelector: (selector: string) => parsed.querySelector(selector),
    }
    const getComputedStyle = (el: HTMLElement) => ({
      display:
        el.style.display || DISPLAY[el.tagName.toUpperCase()] || 'inline',
      visibility: 'visible',
    })
    const output = new Function(
      'document',
      'window',
      'getComputedStyle',
      `return ${buildContentMarkdownExpression({ includeLinks: true })}`,
    )(document, { innerHeight: 800, innerWidth: 1200 }, getComputedStyle)
    expect(output).toBe(
      '# Big title\n\n| 12 | 34 |\n| --- | --- |\n\none\n\ntwo',
    )
  })

  it('reads text inside open shadow roots', async () => {
    const { document, window } = parseHTML(
      '<html><body><div>Outside text</div><div id="host"></div></body></html>',
    )
    const host = document.getElementById('host') as unknown as Element & {
      attachShadow: (init: { mode: 'open' }) => ShadowRoot
    }
    const shadow = host.attachShadow({ mode: 'open' })
    shadow.innerHTML =
      '<h2>Order 4711</h2><p>Your parcel arrives on Friday.</p>'
    const getComputedStyle = (el: HTMLElement) => ({
      display: el.style.display || DISPLAY[el.tagName] || 'inline',
      visibility: 'visible',
    })
    const readDocument = new Function(
      'document',
      'window',
      'getComputedStyle',
      `return ${buildContentMarkdownExpression({ includeLinks: true })}`,
    ) as (
      document: Document,
      window: { innerHeight: number; innerWidth: number },
      getComputedStyle: (el: HTMLElement) => {
        display: string
        visibility: string
      },
    ) => string
    expect(readDocument(document, window, getComputedStyle)).toBe(
      'Outside text\n\n## Order 4711\n\nYour parcel arrives on Friday.',
    )
    const session = {
      Runtime: {
        evaluate: async ({ expression }: { expression: string }) => ({
          result: {
            value: new Function('document', 'window', `return ${expression}`)(
              document,
              window,
            ),
          },
        }),
      },
    } as unknown as Parameters<typeof getPageHtml>[0]
    const html = await getPageHtml(session)
    expect(html).toContain('Order 4711')
    expect(html).toContain('Your parcel arrives on Friday.')
    expect(html).toContain('Outside text')
  })

  it('keeps nested lists and quotes as they were', () => {
    expect(
      read(
        '<ul><li>One<ul><div><li>Inner</li></div></ul></li><li><div>Two</div></li></ul>',
      ),
    ).toBe('- One\n  - Inner\n- Two')
    expect(
      read('<blockquote><div>12</div><div>34</div></blockquote>after'),
    ).toBe('> 12\n> 34\n\nafter')
  })
})

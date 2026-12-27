import { describe, expect, it } from 'bun:test'
import { parseHTML } from 'linkedom'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import {
  extractTableDataFromElement,
  tableDataToCSV,
  tableDataToMarkdown,
  tableDataToTSV,
} from 'streamdown'
import { Message, MessageContent, MessageResponse } from './message'

const PASTED = `See [the docs](https://example.com) and \`code\`.

> quoted

\`\`\`
x = 1
\`\`\`

| a | b |
|---|---|
| 1 | 2 |`

const html = renderToStaticMarkup(
  createElement(
    Message,
    { from: 'user' },
    createElement(
      MessageContent,
      null,
      createElement(MessageResponse, null, PASTED),
    ),
  ),
)
  .replaceAll('&amp;', '&')
  .replaceAll('&quot;', '"')
  .replaceAll('&gt;', '>')

/** The own-message rule for a part Streamdown really draws. */
const ownRule = (part: string, utility: string) => {
  expect(html).toContain(`data-streamdown="${part}"`)
  expect(html).toContain(
    `group-[.is-user]:[&_[data-streamdown="${part}"]]:${utility}`,
  )
}

/** What a reader sees, without tags or entities. */
const textOf = (html: string) =>
  html
    .replace(/<[^>]*>/g, '')
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&#x27;', "'")
    .replaceAll('&amp;', '&')

const reply = (text: string, props: Record<string, unknown> = {}) =>
  renderToStaticMarkup(createElement(MessageResponse, props, text))

describe('text in angle brackets', () => {
  it.each([
    'if a<b and c>d then stop',
    'Write to <first name> about order <number>',
    'Run git clone <repository-url> and then open Map<K> or List<String>',
    'What does <b> do?',
  ])('is shown as typed: %s', (text) => {
    expect(textOf(reply(text))).toBe(text)
  })

  it('still draws <br> as a line break in a table', () => {
    const html = reply('| a | b |\n|---|---|\n| x<br>y | z |')
    expect(html).toContain('x<br')
    expect(html).not.toContain('&lt;br')
  })

  it('still draws harmless raw HTML', () => {
    const html = reply('<details><summary>More</summary>body</details>')
    expect(html).toContain('<details>')
    expect(html).toContain('<summary>')
  })

  it('keeps raw HTML links as links', () => {
    const html = reply('<a href="https://example.com">site</a>')
    expect(textOf(html)).toBe('site')
    expect(html).toContain('data-streamdown="link"')
    expect(html).not.toContain('&lt;a')
  })
})

describe('links within the reply', () => {
  it('keeps footnote links as anchors to the footnote', () => {
    const footnote = reply(
      'Water boils[^1].\n\nMore text.\n\n[^1]: Physics handbook, page 3.',
    )
    expect(footnote).toContain('href="#user-content-fn-1"')
    expect(footnote).toContain('id="user-content-fn-1"')
    expect(footnote).toContain('href="#user-content-fnref-1"')
    expect(footnote).not.toContain('<button')
  })

  it('gives headings an id that a link in the reply can reach', () => {
    const html = reply('## My heading\n\n[go](#my-heading)')
    expect(html).toContain('id="my-heading"')
    expect(html).toContain('href="#my-heading"')
    expect(html).not.toContain('<button')
  })
})

describe('tables with links', () => {
  it('keeps the address when a table is copied or downloaded', () => {
    const html = reply(
      '| sum | lines | link |\n|---|---|---|\n| 1+1 | a<br>b | [shop](https://example.com/l) |',
    )
    expect(html).toContain('href="https://example.com/l"')
    const { window, document } = parseHTML(
      `<!doctype html><body>${html}</body>`,
    )
    const table = document.querySelector('table') as unknown as HTMLElement
    expect(table).not.toBeNull()
    const previousNode = (globalThis as { Node?: unknown }).Node
    ;(globalThis as { Node?: unknown }).Node = window.Node
    try {
      const data = extractTableDataFromElement(table)
      expect(tableDataToMarkdown(data)).toContain(
        'shop (https://example.com/l)',
      )
      expect(tableDataToCSV(data)).toContain('shop (https://example.com/l)')
      expect(tableDataToTSV(data)).toContain('shop (https://example.com/l)')
    } finally {
      ;(globalThis as { Node?: unknown }).Node = previousNode
    }
  })
})

describe('finished text', () => {
  it.each([
    'The range is [0, 10) and it excludes 10',
    'why does arr[i fail',
    'def f(*args, **kwargs): what is this',
    'https://en.wikipedia.org/wiki/Mercury_(planet)',
    '_id is the key',
  ])('is shown as written, not repaired: %s', (text) => {
    expect(textOf(reply(text))).toBe(text)
  })
})

describe('line breaks in the user message', () => {
  it('keeps every line when the message asks for it', () => {
    const html = reply('Shopping list:\nmilk\neggs\nbread', {
      preserveLineBreaks: true,
    })
    expect(html).toContain('Shopping list:<br')
    expect(textOf(html.replace(/\n*<br[^>]*>\n*/g, '\n'))).toBe(
      'Shopping list:\nmilk\neggs\nbread',
    )
  })
})

describe("the user's own message", () => {
  it('uses the normal text colour on parts with their own background', () => {
    ownRule('code-block', 'text-foreground')
    ownRule('table-wrapper', 'text-foreground')
    ownRule('inline-code', 'text-foreground')
  })

  it('draws links, quotes and code labels in the colour of the text around them', () => {
    ownRule('link', 'text-inherit')
    ownRule('blockquote', 'text-inherit')
    ownRule('code-block-header', 'text-inherit')
  })
})

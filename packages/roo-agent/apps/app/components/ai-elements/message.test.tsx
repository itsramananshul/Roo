import { describe, expect, it } from 'bun:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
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

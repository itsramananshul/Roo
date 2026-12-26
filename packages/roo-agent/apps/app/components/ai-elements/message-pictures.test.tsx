/** A picture is fetched when it is drawn, so a reply may not draw one from the internet. */

import { describe, expect, it } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { MessageResponse } from './message'
import { Reasoning, ReasoningContent } from './reasoning'

const REMOTE = 'https://site.example/p.png?d=private'

function reply(text: string): string {
  return renderToStaticMarkup(<MessageResponse>{text}</MessageResponse>)
}

function expectNothingLoads(html: string) {
  expect(html).not.toContain('<img')
  expect(html).not.toContain('<source')
  expect(html.toLowerCase()).not.toContain('srcset')
}

describe('pictures in a reply', () => {
  it('shows a picture from the internet as a link', () => {
    const html = reply(`Result ![status](${REMOTE})`)
    expectNothingLoads(html)
    expect(html).toContain('data-streamdown="link"')
    expect(html).toContain('status')
  })

  it('names the address when the picture has no text', () => {
    const html = reply(`![](${REMOTE})`)
    expectNothingLoads(html)
    expect(html).toContain('site.example')
  })

  it.each([
    ['raw HTML', `<img src="${REMOTE}" alt="x">`],
    [
      'a picture with sources',
      `<picture><source srcset="${REMOTE}"><img src="/Users/me/a.png"></picture>`,
    ],
    ['a linked picture', `[![x](${REMOTE})](https://other.example)`],
    ['a table', `| a |\n| - |\n| ![x](${REMOTE}) |`],
  ])('loads nothing from the internet: %s', (_name, text) => {
    const html = reply(text)
    expect(html).not.toMatch(/<img[^>]*site\.example/)
    expect(html.toLowerCase()).not.toContain('srcset')
    expect(html).toContain('x')
  })

  it('still shows a picture that is on this computer', () => {
    expect(reply('![chart](/Users/me/chart.png)')).toMatch(
      /<img[^>]*src="\/Users\/me\/chart\.png"/,
    )
  })

  it('loads nothing from the internet in the thinking text', () => {
    const html = renderToStaticMarkup(
      <Reasoning defaultOpen>
        <ReasoningContent>{`![x](${REMOTE})`}</ReasoningContent>
      </Reasoning>,
    )
    expectNothingLoads(html)
    expect(html).toContain('data-streamdown="link"')
  })
})

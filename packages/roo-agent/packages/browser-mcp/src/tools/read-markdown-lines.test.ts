import { describe, expect, it } from 'bun:test'
import { buildContentMarkdownExpression } from '@roo/browser-core/content-markdown'
import { parseHTML } from 'linkedom'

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

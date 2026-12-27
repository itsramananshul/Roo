import { describe, expect, it } from 'bun:test'
import { REMOTE_MARKDOWN_SCRIPT } from '../../../src/api/remote/mobile-markdown'

interface RooMarkdown {
  render(source: string): string
  blocks(source: string): string[]
  inline(source: string): string
  escapeHtml(value: unknown): string
  safeUrl(raw: string, kind: 'link' | 'image'): string | null
}

// Evaluates the exact script the phone page ships.
const md = new Function(
  `${REMOTE_MARKDOWN_SCRIPT}\nreturn RooMarkdown;`,
)() as RooMarkdown

const FENCE = '```'

describe('phone markdown renderer', () => {
  describe('escaping', () => {
    it('shows raw HTML as text', () => {
      const html = md.render(
        '<script>alert(1)</script> and <img src=x onerror="alert(1)">',
      )
      expect(html).not.toContain('<script')
      expect(html).not.toContain('<img')
      expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;')
      expect(html).toContain('onerror=&quot;alert(1)&quot;')
    })

    it('escapes inside code spans, code blocks, tables and headings', () => {
      expect(md.render('`<b>x</b>`')).toBe(
        '<p><code>&lt;b&gt;x&lt;/b&gt;</code></p>',
      )
      expect(md.render(`${FENCE}html\n<div onclick="x">\n${FENCE}`)).toContain(
        '<pre><code>&lt;div onclick=&quot;x&quot;&gt;</code></pre>',
      )
      expect(
        md.render('| <i>a</i> | b |\n| --- | --- |\n| <u>c</u> | d |'),
      ).toContain('<th>&lt;i&gt;a&lt;/i&gt;</th>')
      expect(md.render('## <em>hi</em>')).toBe(
        '<h2>&lt;em&gt;hi&lt;/em&gt;</h2>',
      )
    })

    it('cannot be tricked by the placeholder character', () => {
      const html = md.render('a \u00000\u0000 `<x>` b')
      expect(html).not.toContain('\u0000')
      expect(html).toBe('<p>a 0 <code>&lt;x&gt;</code> b</p>')
    })

    it('escapes a code block language label', () => {
      const html = md.render(`${FENCE}"><img src=x>\nx\n${FENCE}`)
      expect(html).not.toContain('<img')
      expect(html).toContain('<span>img</span>')
    })
  })

  describe('links and images', () => {
    it('allows only http(s) and mailto links', () => {
      expect(md.render('[ok](https://example.com/a?b=1&c=2)')).toBe(
        '<p><a href="https://example.com/a?b=1&amp;c=2" target="_blank" rel="noopener noreferrer nofollow">ok</a></p>',
      )
      expect(md.render('[mail](mailto:a@example.com)')).toContain(
        'href="mailto:a@example.com"',
      )
      for (const bad of [
        'javascript:alert(1)',
        'JaVaScRiPt:alert(1)',
        'java\tscript:alert(1)',
        ' javascript:alert(1)',
        'vbscript:msgbox(1)',
        'data:text/html,<script>alert(1)</script>',
        'file:///etc/passwd',
        '//evil.example/x',
        '/relative/path',
      ]) {
        const html = md.render(`[click](${bad})`)
        expect(html).not.toContain('<a ')
        expect(html).not.toContain('href=')
      }
    })

    it('never lets a URL break out of its attribute', () => {
      const html = md.render('[x](https://a.example/"onmouseover="alert(1))')
      expect(html).not.toContain('" onmouseover')
      expect(html).not.toMatch(/<a [^>]*onmouseover/)
    })

    it('renders safe images and refuses scriptable ones', () => {
      expect(md.render('![dot](data:image/png;base64,iVBORw0KGgo=)')).toContain(
        '<img src="data:image/png;base64,iVBORw0KGgo="',
      )
      for (const bad of [
        'data:image/svg+xml;base64,PHN2Zz4=',
        'javascript:alert(1)',
        'data:text/html;base64,PHNjcmlwdD4=',
      ]) {
        const html = md.render(`![x](${bad})`)
        expect(html).not.toContain('<img')
        expect(html).toContain('Image: x')
      }
    })

    it('never loads a picture from the internet by itself', () => {
      const link = (href: string, label: string) =>
        `<p><a href="${href}" target="_blank" rel="noopener noreferrer nofollow">${label}</a></p>`
      const src = 'https://example.com/c.png?d=private'
      expect(md.render(`![a <b>](${src})`)).toBe(link(src, 'a &lt;b&gt;'))
      expect(md.render(`![](${src})`)).toBe(link(src, src))
      expect(md.render(`[![chart](${src})](https://example.org/)`)).toBe(
        link('https://example.org/', 'chart'),
      )
      expect(
        md.render(`| a |\n| --- |\n| ![x](HTTPS://example.com/c.png) |`),
      ).not.toContain('<img')
    })

    it('autolinks bare URLs without swallowing sentence punctuation', () => {
      const long = `https://example.com/${'segment/'.repeat(30)}end?q=${'x'.repeat(80)}`
      const html = md.render(`See ${long}. Or (https://example.org/a_b_c).`)
      expect(html).toContain(`<a href="${long}"`)
      expect(html).toContain('</a>. Or (<a href="https://example.org/a_b_c"')
      expect(html).toContain('</a>).</p>')
      expect(html).not.toContain('<em>')
    })

    it('does not link inside code', () => {
      expect(md.render('`https://example.com`')).toBe(
        '<p><code>https://example.com</code></p>',
      )
    })
  })

  describe('blocks', () => {
    it('wraps code blocks in a scroll box with a copy button', () => {
      const html = md.render(
        `Intro\n\n${FENCE}ts\nconst x = 1\n  indented()\n${FENCE}\n\nAfter`,
      )
      expect(html).toBe(
        '<p>Intro</p><div class="md-code"><div class="md-code-bar"><span>ts</span>' +
          '<button type="button" class="md-copy" data-copy-code aria-label="Copy code">Copy</button></div>' +
          '<pre><code>const x = 1\n  indented()</code></pre></div><p>After</p>',
      )
    })

    it('renders an unterminated fence as code while a reply streams', () => {
      const blocks = md.blocks(`Here:\n${FENCE}py\nprint("hi")\n`)
      expect(blocks).toHaveLength(2)
      expect(blocks[1]).toContain(
        '<pre><code>print(&quot;hi&quot;)\n</code></pre>',
      )
    })

    it('wraps tables in their own scroll box', () => {
      const html = md.render(
        '| Name | Price |\n|:--|--:|\n| A `a|b` | $1 |\n| B \\| C | $2 |',
      )
      expect(html.startsWith('<div class="md-table"><table>')).toBe(true)
      expect(html).toContain('<th style="text-align:left">Name</th>')
      expect(html).toContain('<td style="text-align:right">$1</td>')
      expect(html).toContain('<code>a|b</code>')
      expect(html).toContain('<td style="text-align:left">B | C</td>')
    })

    it('keeps a final # in a heading unless a space closes it', () => {
      expect(md.render('## Learning C#')).toBe('<h2>Learning C#</h2>')
      expect(md.render('# F# and C#')).toBe('<h1>F# and C#</h1>')
      expect(md.render('## Title ##')).toBe('<h2>Title</h2>')
    })

    it('renders headings, quotes, rules and emphasis', () => {
      expect(
        md.render('# Title\n\n> quoted **bold**\n\n---\n\n*a* _b_ ~~c~~'),
      ).toBe(
        '<h1>Title</h1><blockquote><p>quoted <strong>bold</strong></p></blockquote><hr>' +
          '<p><em>a</em> <em>b</em> <del>c</del></p>',
      )
      expect(md.render('snake_case_name and 2*3*4')).toBe(
        '<p>snake_case_name and 2*3*4</p>',
      )
    })

    it('renders tight, ordered, nested and task lists', () => {
      expect(md.render('- one\n- two\n  - nested\n- three')).toBe(
        '<ul><li>one</li><li>two<ul><li>nested</li></ul></li><li>three</li></ul>',
      )
      expect(md.render('3. c\n4. d')).toBe(
        '<ol start="3"><li>c</li><li>d</li></ol>',
      )
      expect(md.render('- [x] done\n- [ ] todo')).toContain(
        '<li class="md-task-item"><span class="md-task done" aria-hidden="true"></span>done</li>',
      )
    })

    it('keeps line breaks inside a paragraph', () => {
      expect(md.render('line one\nline two')).toBe(
        '<p>line one<br>line two</p>',
      )
    })

    it('returns one element per top-level block', () => {
      const blocks = md.blocks(
        `# H\n\npara\n\n- a\n- b\n\n${FENCE}\ncode\n${FENCE}\n\n| a | b |\n|---|---|\n| 1 | 2 |`,
      )
      expect(blocks.map((block) => block.slice(0, 4))).toEqual([
        '<h1>',
        '<p>p',
        '<ul>',
        '<div',
        '<div',
      ])
    })
  })
})

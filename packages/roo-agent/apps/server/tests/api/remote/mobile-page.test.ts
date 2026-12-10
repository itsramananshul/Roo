import { describe, expect, it } from 'bun:test'
import { REMOTE_MARKDOWN_SCRIPT } from '../../../src/api/remote/mobile-markdown'
import { REMOTE_MOBILE_PAGE } from '../../../src/api/remote/mobile-page'
import { REMOTE_STREAM_SCRIPT } from '../../../src/api/remote/mobile-stream'

function scripts(html: string): string[] {
  return [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1])
}

describe('phone page document', () => {
  it('ships scripts that compile, with the shared renderers inlined', () => {
    const bodies = scripts(REMOTE_MOBILE_PAGE)
    expect(bodies).toHaveLength(2)
    expect(bodies[0]).toContain(REMOTE_MARKDOWN_SCRIPT)
    expect(bodies[0]).toContain(REMOTE_STREAM_SCRIPT)
    for (const body of bodies) {
      expect(() => new Function(body)).not.toThrow()
    }
  })

  it('keeps inputs at 16px or more so iOS does not zoom on focus', () => {
    for (const rule of REMOTE_MOBILE_PAGE.matchAll(
      /(?:input|textarea)[^{}]*\{([^}]*)\}/g,
    )) {
      const size = /font-size:(\d+(?:\.\d+)?)px/.exec(rule[1])
      if (size) expect(Number(size[1])).toBeGreaterThanOrEqual(16)
    }
    expect(REMOTE_MOBILE_PAGE).toContain('body{font:16px/1.5 var(--font);')
  })

  it('lets nothing but its own boxes scroll sideways', () => {
    expect(REMOTE_MOBILE_PAGE).toMatch(
      /\.scroller\{[^}]*overflow-y:auto;overflow-x:hidden/,
    )
    expect(REMOTE_MOBILE_PAGE).toMatch(/\.md-code pre\{[^}]*overflow-x:auto/)
    expect(REMOTE_MOBILE_PAGE).toMatch(/\.md-table\{[^}]*overflow-x:auto/)
    expect(REMOTE_MOBILE_PAGE).toMatch(/\.parts\{[^}]*overflow-wrap:anywhere/)
  })

  it('keeps the bearer token out of URLs', () => {
    expect(REMOTE_MOBILE_PAGE).not.toMatch(/[?&]token=/)
    expect(REMOTE_MOBILE_PAGE).toContain(
      "headers: { authorization: 'Bearer ' + token }",
    )
  })
})

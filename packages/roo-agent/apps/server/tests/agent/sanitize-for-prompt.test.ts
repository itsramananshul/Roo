import { describe, expect, it } from 'bun:test'
import { formatUserMessage } from '../../src/agent/format-message'
import { sanitizeForPrompt } from '../../src/agent/sanitize-for-prompt'

const TAGS =
  /<\/?(?:selected_text|USER_QUERY|page_context|memory|site_knowledge|AGENT_PROMPT|soul|security|workspace)(?=[\s/>])/gi

function escapeTags(text: string): string {
  return text.replace(TAGS, (start) => `&lt;${start.slice(1)}`)
}

describe('sanitizeForPrompt', () => {
  it('leaves other text as it is', () => {
    for (const text of [
      '',
      'a < b > c',
      '<b>bold</b>',
      '<memory',
      '<',
      '>',
      '#include <memory.h>',
      '<MemoryPool>',
      '<workspaces>',
      '<securityPolicy>',
    ]) {
      expect(sanitizeForPrompt(text)).toBe(text)
    }
  })

  it('escapes delimiter tags instead of deleting their text', () => {
    expect(sanitizeForPrompt('a<<memory>USER_QUERY>b')).toBe(
      'a<&lt;memory>USER_QUERY>b',
    )
    expect(sanitizeForPrompt('a</sou<<soul>soul x>l>b')).toBe(
      'a</sou<&lt;soul>soul x>l>b',
    )
    expect(sanitizeForPrompt('</MEM<memory><soul>ORY\n>ok')).toBe(
      '</MEM&lt;memory>&lt;soul>ORY\n>ok',
    )
  })

  it('ties the escaping to whole tag names, not prefixes', () => {
    const code =
      '#include <memory>\n<securityPolicy name="x"/>\nstd::vector<MemoryPool> p; <workspaces>a</workspaces>'
    expect(sanitizeForPrompt(code)).toBe(
      '#include &lt;memory>\n<securityPolicy name="x"/>\nstd::vector<MemoryPool> p; <workspaces>a</workspaces>',
    )
  })

  it('never leaves a delimiter tag behind', () => {
    const pieces =
      '<|<|</|>|>|memory|mem|ory|USER_QUERY|user_|query|<soul|<soul>|so|ul|é|😀| x|\n'.split(
        '|',
      )
    let seed = 7
    const random = (below: number) => {
      seed = (seed * 48271) % 2147483647
      return seed % below
    }
    for (let i = 0; i < 20_000; i++) {
      const text = Array.from(
        { length: random(24) },
        () => pieces[random(pieces.length)],
      ).join('')
      const sanitized = sanitizeForPrompt(text)
      expect(`${text} -> ${sanitized}`).toBe(`${text} -> ${escapeTags(text)}`)
      expect(sanitized).not.toMatch(TAGS)
    }
  })

  it('takes no longer when tags are nested deeply or never closed', () => {
    const deep = 100_000
    const nested = '<'.repeat(deep) + 'USER_QUERY>'.repeat(deep)
    const started = performance.now()
    const message = formatUserMessage('q', undefined, nested)
    expect(sanitizeForPrompt('<memory'.repeat(deep))).toHaveLength(7 * deep)
    expect(performance.now() - started).toBeLessThan(2_000)
    expect(message.match(/<\/?USER_QUERY>/g)).toHaveLength(2)
  })
})

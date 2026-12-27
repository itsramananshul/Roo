import { describe, expect, it } from 'bun:test'
import { formatUserMessage } from '../../src/agent/format-message'
import { sanitizeForPrompt } from '../../src/agent/sanitize-for-prompt'

const TAGS =
  /<\/?(?:selected_text|USER_QUERY|page_context|memory|site_knowledge|AGENT_PROMPT|soul|security|workspace)[^>]*>/gi

/** The plain way: round after round over the whole text. */
function roundByRound(text: string): string {
  const stripped = text.replace(TAGS, '')
  return stripped === text ? text : roundByRound(stripped)
}

describe('sanitizeForPrompt', () => {
  it('leaves other text as it is', () => {
    for (const text of ['', 'a < b > c', '<b>bold</b>', '<memory', '<', '>']) {
      expect(sanitizeForPrompt(text)).toBe(text)
    }
  })

  it('removes tags that appear once another is gone', () => {
    expect(sanitizeForPrompt('a<<memory>USER_QUERY>b')).toBe('ab')
    expect(sanitizeForPrompt('a</sou<<soul>soul x>l>b')).toBe('ab')
    expect(sanitizeForPrompt('</MEM<memory><soul>ORY\n>ok')).toBe('ok')
  })

  it('gives what going over the text again and again gives', () => {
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
      expect(`${text} -> ${sanitizeForPrompt(text)}`).toBe(
        `${text} -> ${roundByRound(text)}`,
      )
    }
  })

  it('takes no longer when tags are nested deeply or never closed', () => {
    const deep = 100_000
    const nested = '<'.repeat(deep) + 'USER_QUERY>'.repeat(deep)
    const started = performance.now()
    const message = formatUserMessage('q', undefined, nested)
    expect(sanitizeForPrompt('<memory'.repeat(deep))).toHaveLength(7 * deep)
    expect(performance.now() - started).toBeLessThan(2_000)
    expect(message.match(/USER_QUERY/g)).toHaveLength(2)
  })
})

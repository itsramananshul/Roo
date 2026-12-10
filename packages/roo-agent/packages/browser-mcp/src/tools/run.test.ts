import { describe, expect, it } from 'bun:test'
import type { BrowserSession } from '@roo/browser-core/core/session'
import { executeTool } from './framework'
import { run } from './run'

const session = {} as unknown as BrowserSession

function textOf(result: { content?: Array<{ type: string; text?: string }> }) {
  return (result.content ?? []).map((part) => part.text ?? '').join('\n')
}

describe('run', () => {
  for (const code of [
    'return document.title',
    'return window.location.href',
    'await page.click("#submit")',
  ]) {
    it(`points page JavaScript at evaluate: ${code}`, async () => {
      const result = await executeTool(run, { code }, { session })
      expect(result.isError).toBe(true)
      expect(textOf(result)).toContain('not inside the page')
      expect(textOf(result)).toContain('evaluate tool')
    })
  }

  it('adds no hint to other errors', async () => {
    const result = await executeTool(
      run,
      { code: 'throw new Error("boom")' },
      { session },
    )
    expect(result.isError).toBe(true)
    expect(textOf(result)).toContain('boom')
    expect(textOf(result)).not.toContain('evaluate tool')
  })

  it('returns a value', async () => {
    const result = await executeTool(run, { code: 'return 1 + 1' }, { session })
    expect(result.isError).toBeFalsy()
    expect(textOf(result)).toContain('return: 2')
  })
})

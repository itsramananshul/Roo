import { describe, expect, it } from 'bun:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { LlmHubHeader } from './LlmHubHeader'

describe('the LLM hub page heading', () => {
  it('uses the same name as its settings menu entry', () => {
    const html = renderToStaticMarkup(createElement(LlmHubHeader))
    expect(html).toContain('>AI chats<')
    expect(html).not.toContain('LLM Chat')
  })
})

import { describe, expect, it } from 'bun:test'
import { agentForMode, inferMode } from './auto-mode'

describe('inferMode', () => {
  it('sends questions to the read-only assistant', () => {
    expect(inferMode('What does this page say?')).toBe('ask')
    expect(inferMode('Summarize the selected text.')).toBe('ask')
    expect(inferMode('Explain this error message')).toBe('ask')
    expect(inferMode('how much does this laptop cost')).toBe('ask')
  })

  it('sends tasks and URLs to the agent', () => {
    expect(inferMode('Open example.com and summarize it.')).toBe('agent')
    expect(inferMode('Click the Add to Chrome button.')).toBe('agent')
    expect(inferMode('Install the 1Password extension.')).toBe('agent')
    expect(
      inferMode('Find the best laptop under $1,500 and cite sources.'),
    ).toBe('agent')
    expect(inferMode('Go to https://example.org and read it')).toBe('agent')
    expect(inferMode('can you log in and download the invoice?')).toBe('agent')
  })

  it('maps a mode to the OpenCode agent that runs it', () => {
    expect(agentForMode('ask')).toBe('browser-ask')
    expect(agentForMode('agent')).toBe('browser-agent')
  })
})

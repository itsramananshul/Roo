import { describe, expect, it } from 'bun:test'
import {
  findHomeSendTarget,
  resolveHomeLlmRoutingMode,
} from './home-compose.helpers'

describe('resolveHomeLlmRoutingMode', () => {
  it('waits for capability initialization before falling back', () => {
    expect(
      resolveHomeLlmRoutingMode({
        capabilitiesLoading: true,
        supportsInlineChat: false,
      }),
    ).toBe('wait')
  })

  it('uses inline chat when capability checks pass', () => {
    expect(
      resolveHomeLlmRoutingMode({
        capabilitiesLoading: false,
        supportsInlineChat: true,
      }),
    ).toBe('inline-chat')
  })

  it('falls back after capability checks finish unsupported', () => {
    expect(
      resolveHomeLlmRoutingMode({
        capabilitiesLoading: false,
        supportsInlineChat: false,
      }),
    ).toBe('sidepanel')
  })
})

describe('findHomeSendTarget', () => {
  const roo = { kind: 'llm', id: 'roo' }
  const claude = { kind: 'acp', id: 'claude' }
  const chatTargets = [roo, claude]

  it('finds the picked target', () => {
    expect(
      findHomeSendTarget({
        selectedProvider: { kind: 'acp', id: 'claude' },
        chatTargets,
        llmRoutingMode: 'wait',
      }),
    ).toBe(claude)
  })

  // Each null keeps the typed task in the home composer instead of clearing it.
  it('has nowhere to send with nothing picked', () => {
    expect(
      findHomeSendTarget({
        selectedProvider: null,
        chatTargets,
        llmRoutingMode: 'inline-chat',
      }),
    ).toBeNull()
  })

  it('holds an LLM send while routing is still loading', () => {
    expect(
      findHomeSendTarget({
        selectedProvider: { kind: 'llm', id: 'roo' },
        chatTargets,
        llmRoutingMode: 'wait',
      }),
    ).toBeNull()
  })

  it('has nowhere to send when the picked target is gone', () => {
    expect(
      findHomeSendTarget({
        selectedProvider: { kind: 'llm', id: 'removed' },
        chatTargets,
        llmRoutingMode: 'inline-chat',
      }),
    ).toBeNull()
  })
})

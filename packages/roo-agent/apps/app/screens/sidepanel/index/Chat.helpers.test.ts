import { describe, expect, it, mock } from 'bun:test'
import { attachedTabsLabel, buildChatErrorProps } from './Chat.helpers'

describe('attachedTabsLabel', () => {
  it('counts one tab as "1 tab"', () => {
    expect(attachedTabsLabel(0)).toBe('Tabs')
    expect(attachedTabsLabel(1)).toBe('1 tab')
    expect(attachedTabsLabel(2)).toBe('2 tabs')
  })
})

describe('buildChatErrorProps', () => {
  it('passes a retry handler to chat errors', () => {
    const retryLastTurn = mock(async () => {})
    const error = new Error('Failed to fetch')

    const props = buildChatErrorProps({
      chatError: error,
      selectedProvider: { type: 'openai' },
      retryLastTurn,
    })

    expect(props).toMatchObject({
      error,
      providerType: 'openai',
    })
    expect(props?.onRetry).toBeDefined()

    props?.onRetry?.()

    expect(retryLastTurn).toHaveBeenCalledTimes(1)
  })

  it('returns no props when there is no chat error', () => {
    expect(
      buildChatErrorProps({
        chatError: null,
        retryLastTurn: () => {},
      }),
    ).toBeNull()
  })
})

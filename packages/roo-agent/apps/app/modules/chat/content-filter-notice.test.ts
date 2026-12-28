import { describe, expect, it } from 'bun:test'
import type { UIMessage } from 'ai'
import {
  addContentFilterNotice,
  addReplyNotice,
  CONTENT_FILTER_NOTICE,
  EMPTY_REPLY_NOTICE,
  LENGTH_LIMIT_NOTICE,
} from './content-filter-notice'

const userMessage: UIMessage = {
  id: 'user-1',
  role: 'user',
  parts: [{ type: 'text', text: 'hello' }],
}

function assistant(parts: UIMessage['parts']): UIMessage {
  return {
    id: 'assistant-1',
    role: 'assistant',
    parts,
  }
}

describe('addContentFilterNotice', () => {
  it('adds a visible notice for a content-filtered response with no text', () => {
    const response = assistant([{ type: 'step-start' }])
    const messages = [userMessage, response]

    const next = addContentFilterNotice(messages, response, 'content-filter')

    expect(next).not.toBe(messages)
    expect(next[1]?.parts).toEqual([
      { type: 'step-start' },
      { type: 'text', text: CONTENT_FILTER_NOTICE },
    ])
  })

  it('does not change content-filtered responses that already have text', () => {
    const response = assistant([{ type: 'text', text: 'visible answer' }])
    const messages = [userMessage, response]

    expect(addContentFilterNotice(messages, response, 'content-filter')).toBe(
      messages,
    )
  })

  it('does not change non content-filter responses', () => {
    const response = assistant([])
    const messages = [userMessage, response]

    expect(addContentFilterNotice(messages, response, 'stop')).toBe(messages)
  })

  it('appends a notice response when the filtered message is not in the list', () => {
    const response = assistant([])

    const next = addContentFilterNotice(
      [userMessage],
      response,
      'content-filter',
    )

    expect(next).toEqual([
      userMessage,
      {
        ...response,
        parts: [{ type: 'text', text: CONTENT_FILTER_NOTICE }],
      },
    ])
  })
})

describe('addReplyNotice', () => {
  it('explains a reply cut off by the length limit, also when it has text', () => {
    const response = assistant([{ type: 'text', text: '| a | b' }])
    const next = addReplyNotice([userMessage, response], response, 'length')
    expect(next[1]?.parts).toEqual([
      { type: 'text', text: '| a | b' },
      { type: 'text', text: LENGTH_LIMIT_NOTICE },
    ])
  })

  it('explains an empty reply that stopped normally', () => {
    const response = assistant([{ type: 'step-start' }])
    const next = addReplyNotice([userMessage, response], response, 'stop')
    expect(next[1]?.parts).toEqual([
      { type: 'step-start' },
      { type: 'text', text: EMPTY_REPLY_NOTICE },
    ])
  })

  it('does not call a tool-only reply empty', () => {
    const response = assistant([
      { type: 'dynamic-tool', toolCallId: 't1', toolName: 'read' },
    ] as UIMessage['parts'])
    expect(addReplyNotice([userMessage, response], response, 'stop')).toEqual([
      userMessage,
      response,
    ])
  })
})

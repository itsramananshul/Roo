import { describe, expect, it } from 'bun:test'
import type { UIMessage } from 'ai'
import {
  branchOriginFromSummaries,
  buildForkHint,
  FORK_HINT_PREFIX_CHARS,
  messagePlainText,
  messageRawText,
} from './conversation-branch'

const CODE_PROMPT = 'Fix this:\n\n```ts\nif (a) {\n  return b\n}\n```\nThanks'

describe('message text for edit, replay and copy', () => {
  it('keeps newlines and code blocks as written', () => {
    const message: Pick<UIMessage, 'parts'> = {
      parts: [{ type: 'text', text: CODE_PROMPT }],
    }
    expect(messageRawText(message)).toBe(CODE_PROMPT)
    // The collapsed form is only for matching on the server.
    expect(messagePlainText(message)).toBe(
      'Fix this: ```ts if (a) { return b } ``` Thanks',
    )
  })

  it('joins several text parts and skips non-text parts', () => {
    expect(
      messageRawText({
        parts: [
          { type: 'text', text: 'line one' },
          {
            type: 'file',
            mediaType: 'text/plain',
            url: 'data:text/plain;base64,',
          },
          { type: 'text', text: '  indented' },
        ],
      }),
    ).toBe('line one\n  indented')
  })
})

describe('buildForkHint for long messages', () => {
  it('sends a bounded prefix plus the full length', () => {
    const long = 'word '.repeat(50_000)
    const messages: UIMessage[] = [
      { id: 'u1', role: 'user', parts: [{ type: 'text', text: long }] },
    ]
    const hint = buildForkHint(messages, messages[0] as UIMessage)
    const normalized = messagePlainText(messages[0] as UIMessage)
    expect(hint).toEqual({
      role: 'user',
      text: normalized.slice(0, FORK_HINT_PREFIX_CHARS),
      occurrence: 0,
      length: normalized.length,
    })
    // Well under the server's 100,000-char cap on `hint.text`.
    expect(hint?.text.length).toBe(FORK_HINT_PREFIX_CHARS)
  })

  it('sends a short message whole, without a length', () => {
    const messages: UIMessage[] = [
      { id: 'u1', role: 'user', parts: [{ type: 'text', text: 'hello' }] },
    ]
    expect(buildForkHint(messages, messages[0] as UIMessage)).toEqual({
      role: 'user',
      text: 'hello',
      occurrence: 0,
    })
  })
})

describe('branchOriginFromSummaries', () => {
  const summaries = [
    { id: 'src', lastUserMessage: 'find flights' },
    {
      id: 'fork',
      forkedFromConversationId: 'src',
      forkedFromMessageId: 'a1',
    },
    { id: 'orphan', forkedFromConversationId: 'deleted' },
  ]

  it('reads lineage and the source title from list metadata', () => {
    expect(branchOriginFromSummaries(summaries, 'fork')).toEqual({
      sourceId: 'src',
      forkedFromMessageId: 'a1',
      sourceTitle: 'find flights',
    })
  })

  it('is null for an ordinary, unsaved or orphaned conversation', () => {
    expect(branchOriginFromSummaries(summaries, 'src')).toBeNull()
    expect(branchOriginFromSummaries(summaries, 'unsaved')).toBeNull()
    expect(branchOriginFromSummaries(summaries, 'orphan')).toBeNull()
  })

  it('reads a message of an older version, without parts', () => {
    const message = { id: 'old', role: 'user' } as unknown as UIMessage
    expect([messageRawText(message), messagePlainText(message)]).toEqual([
      '',
      '',
    ])
  })
})

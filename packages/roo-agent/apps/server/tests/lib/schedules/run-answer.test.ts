import { describe, expect, it } from 'bun:test'
import type { UIMessageChunk } from 'ai'
import { runAnswer } from '../../../src/lib/schedules/run-answer'

const text = (delta: string): UIMessageChunk => ({
  type: 'text-delta',
  id: 't',
  delta,
})
const tool: UIMessageChunk = {
  type: 'tool-input-available',
  toolCallId: 'c',
  toolName: 'read',
  input: {},
}

describe('runAnswer', () => {
  it('keeps the steps, and the last one as the result', () => {
    expect(
      runAnswer([
        text('I look. '),
        tool,
        text('It is '),
        text('dry.'),
        { type: 'finish' },
      ]),
    ).toEqual({
      result: 'I look. It is dry.',
      finalResult: 'It is dry.',
      executionLog: 'I look.\n\nIt is dry.',
    })
  })

  it('has none for a chat that broke off', () => {
    expect(runAnswer([text('I look.')])).toBeUndefined()
    expect(runAnswer([])).toBeUndefined()
  })
})

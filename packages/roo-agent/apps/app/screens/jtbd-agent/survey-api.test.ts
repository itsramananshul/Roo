import { describe, expect, it } from 'bun:test'
import {
  INTERVIEW_COMPLETE_MARKER,
  parseNdjson,
  splitCompletionMarker,
} from './survey-api'

describe('survey stream parsing', () => {
  it('splits complete lines and carries the rest', () => {
    const { events, rest } = parseNdjson(
      '{"type":"text","delta":"Hi"}\n\nnot json\n{"type":"do',
    )
    expect(events).toEqual([{ type: 'text', delta: 'Hi' }])
    expect(rest).toBe('{"type":"do')
  })

  it('strips the completion marker, including one still arriving', () => {
    expect(
      splitCompletionMarker(`Thanks!\n${INTERVIEW_COMPLETE_MARKER}\n`),
    ).toEqual({ text: 'Thanks!', complete: true })
    expect(splitCompletionMarker('Thanks!\n[[INTERV')).toEqual({
      text: 'Thanks!',
      complete: false,
    })
    expect(splitCompletionMarker('What next?')).toEqual({
      text: 'What next?',
      complete: false,
    })
  })
})

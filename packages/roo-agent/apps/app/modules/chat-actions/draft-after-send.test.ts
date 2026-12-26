import { describe, expect, it } from 'bun:test'
import { draftAfterSend } from './draft-after-send'

describe('draftAfterSend', () => {
  it('empties the box when the typed text was sent', () => {
    expect(draftAfterSend('my question')).toBe('')
  })

  it('keeps typed text when a suggestion was sent instead', () => {
    expect(draftAfterSend('half a question', 'Summarize this page')).toBe(
      'half a question',
    )
  })
})

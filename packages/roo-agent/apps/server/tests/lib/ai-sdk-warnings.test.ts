import { describe, expect, it } from 'bun:test'
import { createAiSdkWarningLogger } from '../../src/lib/ai-sdk-warnings'

describe('createAiSdkWarningLogger', () => {
  it('logs each distinct warning once', () => {
    const lines: string[] = []
    const log = createAiSdkWarningLogger((text) => lines.push(text))
    const rawInput = {
      type: 'deprecated',
      setting: 'rawInput in output-error UI message parts',
      message: 'Use the "input" field instead.',
    }
    for (let i = 0; i < 1000; i++) log({ warnings: [rawInput] })
    log({ warnings: [{ type: 'other', message: 'something else' }] })
    expect(lines).toHaveLength(2)
    expect(lines[0]).toContain('rawInput')
  })
})

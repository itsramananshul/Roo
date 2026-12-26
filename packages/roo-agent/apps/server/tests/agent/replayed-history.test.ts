import { describe, expect, it } from 'bun:test'
import type { UIMessage } from 'ai'
import { plainEarlierReplies } from '../../src/agent/replayed-history'

function reply(toolName: string): UIMessage {
  return {
    id: 'reply',
    role: 'assistant',
    parts: [
      {
        type: 'dynamic-tool',
        toolName,
        toolCallId: 'call',
        state: 'output-available',
        input: {},
        output: {
          content: [
            { type: 'text', text: 'Saved' },
            { type: 'image', data: 'PICTURE', mimeType: 'image/png' },
          ],
        },
      },
    ],
  }
}

function replay(message: UIMessage): string {
  return JSON.stringify(
    plainEarlierReplies([message], {
      isOwnReply: () => false,
      nativeComputer: false,
      plainToolCallIds: false,
      toolNames: new Set(['my_camera']),
    }),
  )
}

describe('plainEarlierReplies', () => {
  it("leaves out a picture from an outside agent's step", () => {
    const replayed = replay(reply('mcp__roo__screenshot'))
    expect(replayed).toContain('Saved')
    expect(replayed).not.toContain('PICTURE')
  })

  it('keeps a picture when the model has the tool, which sends it as one', () => {
    expect(replay(reply('my_camera'))).toContain('PICTURE')
  })
})

import { describe, expect, it } from 'bun:test'
import { REMOTE_STREAM_SCRIPT } from '../../../src/api/remote/mobile-stream'

interface Part {
  type: string
  text?: string
  state?: string
  errorText?: string
  output?: unknown
}
interface Live {
  id: string | null
  parts: Part[]
  error: string
}
interface RooStream {
  createLive(): Live
  applyChunk(live: Live, event: Record<string, unknown>): boolean
  summarize(
    items: Part[],
    running: boolean,
  ): { label: string; count: number; failed: number }
}

// Evaluates the exact script the phone page ships.
const stream = new Function(
  `${REMOTE_STREAM_SCRIPT}\nreturn RooStream;`,
)() as RooStream

function fold(events: Array<Record<string, unknown>>): Live {
  const live = stream.createLive()
  for (const event of events) stream.applyChunk(live, event)
  return live
}

/** One ACP tool call as the provider streamed it before 84fb584. */
function oldAcpStep(id: string, name: string) {
  return [
    { type: 'tool-input-start', toolCallId: id, toolName: name },
    {
      type: 'tool-input-error',
      toolCallId: id,
      toolName: name,
      input: { url: 'https://example.com' },
      errorText: `Model tried to call unavailable tool '${name}'`,
    },
    { type: 'tool-output-available', toolCallId: id, output: 'ok' },
  ]
}

describe('phone stream folding', () => {
  it('does not count a step as failed once its real output arrives', () => {
    const live = fold([
      { type: 'start', messageId: 'm1' },
      ...oldAcpStep('c1', 'roo_navigate'),
      ...oldAcpStep('c2', 'roo_snapshot'),
      ...oldAcpStep('c3', 'roo_click'),
    ])
    expect(live.id).toBe('m1')
    expect(live.parts.map((part) => part.state)).toEqual([
      'output-available',
      'output-available',
      'output-available',
    ])
    expect(live.parts.every((part) => part.errorText === undefined)).toBe(true)
    expect(stream.summarize(live.parts, false)).toEqual({
      label: 'Worked · 3 steps',
      count: 3,
      failed: 0,
    })
  })

  it('clears an input error when valid input follows', () => {
    const live = fold([
      {
        type: 'tool-input-error',
        toolCallId: 'c1',
        toolName: 'x',
        errorText: 'bad',
      },
      {
        type: 'tool-input-available',
        toolCallId: 'c1',
        toolName: 'x',
        input: {},
      },
    ])
    expect(live.parts[0].state).toBe('input-available')
    expect(stream.summarize(live.parts, true)).toMatchObject({
      label: 'Working… · 1 step',
      failed: 0,
    })
  })

  it('still counts steps whose final state is an error', () => {
    const live = fold([
      {
        type: 'tool-input-available',
        toolCallId: 'a',
        toolName: 'x',
        input: {},
      },
      { type: 'tool-output-error', toolCallId: 'a', errorText: 'timed out' },
      {
        type: 'tool-input-error',
        toolCallId: 'b',
        toolName: 'y',
        errorText: 'no',
      },
      {
        type: 'tool-input-available',
        toolCallId: 'c',
        toolName: 'z',
        input: {},
      },
      { type: 'tool-output-available', toolCallId: 'c', output: 1 },
    ])
    expect(stream.summarize(live.parts, false)).toEqual({
      label: 'Worked · 3 steps · 2 failed',
      count: 3,
      failed: 2,
    })
  })

  it('collects text and reasoning per id, in order', () => {
    const live = fold([
      { type: 'reasoning-start', id: 'r' },
      { type: 'reasoning-delta', id: 'r', delta: 'think' },
      { type: 'text-start', id: 't' },
      { type: 'text-delta', id: 't', delta: 'Hel' },
      { type: 'text-delta', id: 't', delta: 'lo' },
      { type: 'error', errorText: 'boom' },
    ])
    expect(live.parts).toEqual([
      { type: 'reasoning', text: 'think' },
      { type: 'text', text: 'Hello' },
    ])
    expect(live.error).toBe('boom')
  })

  it('ignores unknown chunks', () => {
    const live = stream.createLive()
    expect(stream.applyChunk(live, { type: 'data-usage', data: {} })).toBe(
      false,
    )
    expect(stream.applyChunk(live, { type: 'finish' })).toBe(false)
    expect(live.parts).toEqual([])
  })
})

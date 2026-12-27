import { describe, expect, it } from 'bun:test'
import { STOPPED_TOOL_ERROR_TEXT } from '@roo/shared/constants/tool-results'
import { REMOTE_STREAM_SCRIPT } from '../../../src/api/remote/mobile-stream'

interface Part {
  type: string
  text?: string
  state?: string
  errorText?: string
  output?: unknown
  input?: unknown
  inputText?: string
  toolName?: string
  toolCallId?: string
  providerExecuted?: boolean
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
  ): { label: string; count: number; failed: number; stopped: number }
  isStopped(part: Part, live: boolean): boolean
  mergeToolParts(parts: Part[]): Part[]
  acpText(
    text: unknown,
    title?: string,
  ): { input: string; output: string; state: string } | null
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
      stopped: 0,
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
      stopped: 0,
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

  it('opens a new part when a later turn reuses a text or reasoning id', () => {
    const live = fold([
      { type: 'text-start', id: 'txt-0' },
      { type: 'text-delta', id: 'txt-0', delta: 'first' },
      { type: 'text-start', id: 'txt-0' },
      { type: 'text-delta', id: 'txt-0', delta: 'second' },
      { type: 'reasoning-start', id: 'r' },
      { type: 'reasoning-delta', id: 'r', delta: 'one' },
      { type: 'reasoning-start', id: 'r' },
      { type: 'reasoning-delta', id: 'r', delta: 'two' },
    ])
    expect(live.parts).toEqual([
      { type: 'text', text: 'first' },
      { type: 'text', text: 'second' },
      { type: 'reasoning', text: 'one' },
      { type: 'reasoning', text: 'two' },
    ])
  })

  it('shows the readable title and message of a provider error envelope', () => {
    const envelope = JSON.stringify({
      error: {
        code: 'auth_failed',
        title: 'Authentication failed',
        message: 'Incorrect API key provided',
        retryable: false,
      },
    })
    const live = fold([
      { type: 'error', errorText: envelope },
      {
        type: 'tool-input-available',
        toolCallId: 'a',
        toolName: 'x',
        input: {},
      },
      { type: 'tool-output-error', toolCallId: 'a', errorText: envelope },
      {
        type: 'tool-input-error',
        toolCallId: 'b',
        toolName: 'y',
        errorText: envelope,
      },
    ])
    expect(live.error).toBe('Authentication failed: Incorrect API key provided')
    expect(live.parts[0]?.errorText).toBe(
      'Authentication failed: Incorrect API key provided',
    )
    expect(live.parts[1]?.errorText).toBe(
      'Authentication failed: Incorrect API key provided',
    )
    expect(fold([{ type: 'error', errorText: 'plain failure' }]).error).toBe(
      'plain failure',
    )
  })

  it('ignores unknown chunks', () => {
    const live = stream.createLive()
    expect(stream.applyChunk(live, { type: 'data-usage', data: {} })).toBe(
      false,
    )
    expect(stream.applyChunk(live, { type: 'finish' })).toBe(false)
    expect(live.parts).toEqual([])
  })

  it('keeps the acpx text of a running step', () => {
    const live = fold([
      { type: 'tool-input-start', toolCallId: 't1', toolName: 'bun test' },
      {
        type: 'tool-input-delta',
        toolCallId: 't1',
        inputTextDelta: 'bun test (pending): bun test tests/time',
      },
      {
        type: 'tool-input-delta',
        toolCallId: 't1',
        inputTextDelta: 'tool call (in_progress)',
      },
    ])
    expect(live.parts[0]?.inputText).toBe(
      'bun test (pending): bun test tests/timetool call (in_progress)',
    )
    expect(
      stream.applyChunk(live, {
        type: 'tool-input-delta',
        toolCallId: 'nope',
        inputTextDelta: 'x',
      }),
    ).toBe(false)
  })
})

/** A stored ACP step as the server saved it: once as a static part that got
 * the result, once as a dynamic part closed as interrupted. */
function storedTwice(
  id: string,
  name: string,
  text: string,
  failed = false,
): Part[] {
  return [
    failed
      ? {
          type: `tool-${name}`,
          toolCallId: id,
          state: 'output-error',
          errorText: text,
          providerExecuted: true,
        }
      : {
          type: `tool-${name}`,
          toolCallId: id,
          state: 'output-available',
          output: text,
          providerExecuted: true,
        },
    {
      type: 'dynamic-tool',
      toolName: name,
      toolCallId: id,
      state: 'output-error',
      input: { input: text },
      errorText:
        'Interrupted before this tool finished. No result was recorded.',
      providerExecuted: true,
    },
  ]
}

describe('stored tool parts', () => {
  it('keeps one part per call, the one that got furthest', () => {
    const parts = [
      { type: 'step-start' },
      ...storedTwice(
        't1',
        'Read src/a.ts',
        'Read src/a.ts (pending)tool call (completed): body',
      ),
      { type: 'text', text: 'Checking.' },
      ...storedTwice(
        't2',
        'bun test',
        'bun test (pending): bun testtool call (failed): 1 fail',
        true,
      ),
    ]
    const merged = stream.mergeToolParts(parts)
    expect(merged.map((part) => part.type)).toEqual([
      'step-start',
      'tool-Read src/a.ts',
      'text',
      'tool-bun test',
    ])
    expect(merged[1]).toMatchObject({
      state: 'output-available',
      toolName: 'Read src/a.ts',
      input: { input: 'Read src/a.ts (pending)tool call (completed): body' },
    })
    expect(merged[3]).toMatchObject({
      state: 'output-error',
      errorText: 'bun test (pending): bun testtool call (failed): 1 fail',
    })
    expect(stream.summarize(merged, false).label).toBe(
      'Worked · 2 steps · 1 failed',
    )
    // The input array is left alone.
    expect(parts).toHaveLength(6)
  })

  it('leaves parts without a call id and single calls as they are', () => {
    const parts = [
      {
        type: 'dynamic-tool',
        toolName: 'browser_click',
        toolCallId: 'a',
        state: 'output-available',
      },
      {
        type: 'dynamic-tool',
        toolName: 'browser_click',
        state: 'output-available',
      },
      {
        type: 'dynamic-tool',
        toolName: 'browser_click',
        state: 'output-available',
      },
    ]
    const merged = stream.mergeToolParts(parts)
    expect(merged).toHaveLength(3)
    expect(merged[0]).toBe(parts[0] as Part)
  })
})

describe('stopped steps', () => {
  it('reports a step Stop cut short as stopped, not failed', () => {
    const parts: Part[] = [
      { type: 'dynamic-tool', toolCallId: 'a', state: 'output-available' },
      {
        type: 'dynamic-tool',
        toolCallId: 'b',
        state: 'output-error',
        errorText: STOPPED_TOOL_ERROR_TEXT,
      },
    ]
    expect(stream.summarize(parts, false)).toMatchObject({
      label: 'Worked · 2 steps · stopped',
      failed: 0,
      stopped: 1,
    })
    expect(stream.isStopped(parts[1] as Part, true)).toBe(true)
  })

  it('treats an unfinished step as stopped only once its message is no longer live', () => {
    const part: Part = {
      type: 'dynamic-tool',
      toolCallId: 'a',
      state: 'input-available',
    }
    expect(stream.isStopped(part, true)).toBe(false)
    expect(stream.isStopped(part, false)).toBe(true)
    expect(stream.summarize([part], true).label).toBe('Working… · 1 step')
  })
})

describe('acpx step text', () => {
  it('splits what a step was given from what it returned', () => {
    expect(
      stream.acpText(
        'grep "x" src (pending): srctool call (in_progress)tool call (completed): src/a.ts:3\nsrc/b.ts:4',
        'grep "x" src',
      ),
    ).toEqual({
      input: 'src',
      output: 'src/a.ts:3\nsrc/b.ts:4',
      state: 'completed',
    })
    expect(
      stream.acpText(
        'Read src/a.ts (pending)tool call (in_progress)',
        'Read src/a.ts',
      ),
    ).toEqual({
      input: '',
      output: '',
      state: 'in_progress',
    })
    expect(
      stream.acpText(
        'bun test (pending): bun testtool call (failed): Expected 90 (pending) got 5400',
        'bun test',
      ),
    ).toEqual({
      input: 'bun test',
      output: 'Expected 90 (pending) got 5400',
      state: 'failed',
    })
  })

  it('returns null for text that is not acpx step text', () => {
    expect(
      stream.acpText('Navigated to https://example.com', 'browser_navigate'),
    ).toBeNull()
    expect(stream.acpText('see note (completed) below', 'other')).toBeNull()
    expect(stream.acpText(undefined, 'x')).toBeNull()
    expect(stream.acpText({ content: [] }, 'x')).toBeNull()
  })

  it('counts a result that reports an error as failed', () => {
    const live = fold([
      { type: 'tool-input-start', toolCallId: 'c1', toolName: 'navigate' },
      {
        type: 'tool-output-available',
        toolCallId: 'c1',
        output: {
          content: [{ type: 'text', text: 'navigate failed' }],
          isError: true,
        },
      },
    ])
    expect(stream.summarize(live.parts, false).failed).toBe(1)
  })
})

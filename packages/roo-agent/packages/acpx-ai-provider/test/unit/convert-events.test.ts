import { beforeEach, describe, expect, test } from 'bun:test'
import type {
  LanguageModelV2FinishReason,
  LanguageModelV2StreamPart,
  LanguageModelV2Usage,
} from '@ai-sdk/provider'
import type { AcpRuntimeEvent, AcpRuntimeTurnResult } from 'acpx/runtime'
import { EventTranslator } from '../../src/convert-events'
import { AcpxError } from '../../src/errors'

function makeIdGen(prefix = 'id'): () => string {
  let i = 0
  return () => `${prefix}-${++i}`
}

function newTranslator() {
  return new EventTranslator({ generateId: makeIdGen() })
}

function feed(
  translator: EventTranslator,
  events: AcpRuntimeEvent[],
): LanguageModelV2StreamPart[] {
  return events.flatMap((event) => translator.translate(event))
}

const text = (
  delta: string,
  stream: 'output' | 'thought' = 'output',
): AcpRuntimeEvent => ({ type: 'text_delta', text: delta, stream })

const status = (
  fields: Partial<Extract<AcpRuntimeEvent, { type: 'status' }>>,
): AcpRuntimeEvent => ({ type: 'status', text: '', ...fields })

const tool = (
  fields: Partial<Extract<AcpRuntimeEvent, { type: 'tool_call' }>>,
): AcpRuntimeEvent => ({ type: 'tool_call', text: '', ...fields })

describe('text_delta — output stream', () => {
  test('first delta opens a text block then emits the delta', () => {
    const t = newTranslator()
    expect(feed(t, [text('hello')])).toEqual([
      { type: 'text-start', id: 'id-1' },
      { type: 'text-delta', id: 'id-1', delta: 'hello' },
    ])
  })

  test('subsequent deltas reuse the same block id', () => {
    const t = newTranslator()
    const parts = feed(t, [text('hello '), text('world')])
    expect(parts).toEqual([
      { type: 'text-start', id: 'id-1' },
      { type: 'text-delta', id: 'id-1', delta: 'hello ' },
      { type: 'text-delta', id: 'id-1', delta: 'world' },
    ])
  })

  test('empty deltas do not emit text-delta parts', () => {
    const t = newTranslator()
    const parts = feed(t, [text(''), text('hi')])
    const deltaParts = parts.filter((p) => p.type === 'text-delta')
    expect(deltaParts).toHaveLength(1)
  })

  test('default stream is "output" when stream is unset', () => {
    const t = newTranslator()
    const parts = feed(t, [{ type: 'text_delta', text: 'hi' }])
    expect(parts[0]).toEqual({ type: 'text-start', id: 'id-1' })
  })
})

describe('text_delta — thought stream', () => {
  test('first thought delta opens a reasoning block', () => {
    const t = newTranslator()
    expect(feed(t, [text('thinking', 'thought')])).toEqual([
      { type: 'reasoning-start', id: 'id-1' },
      { type: 'reasoning-delta', id: 'id-1', delta: 'thinking' },
    ])
  })

  test('reasoning deltas accumulate under the same block', () => {
    const t = newTranslator()
    const parts = feed(t, [text('foo', 'thought'), text('bar', 'thought')])
    expect(
      parts.filter((p) => p.type === 'reasoning-delta').map((p) => p.delta),
    ).toEqual(['foo', 'bar'])
  })
})

describe('output ↔ thought transitions', () => {
  test('thought → output closes reasoning then opens text', () => {
    const t = newTranslator()
    const parts = feed(t, [text('think', 'thought'), text('say', 'output')])
    const types = parts.map((p) => p.type)
    expect(types).toEqual([
      'reasoning-start',
      'reasoning-delta',
      'reasoning-end',
      'text-start',
      'text-delta',
    ])
  })

  test('output → thought closes text then opens reasoning', () => {
    const t = newTranslator()
    const parts = feed(t, [text('say', 'output'), text('think', 'thought')])
    expect(parts.map((p) => p.type)).toEqual([
      'text-start',
      'text-delta',
      'text-end',
      'reasoning-start',
      'reasoning-delta',
    ])
  })

  test('block ids are distinct across transitions', () => {
    const t = newTranslator()
    const parts = feed(t, [text('a', 'output'), text('b', 'thought')])
    const ids = parts.flatMap((p) => ('id' in p ? [p.id] : []))
    expect(new Set(ids).size).toBe(2)
  })
})

describe('flush()', () => {
  test('closes an open text block', () => {
    const t = newTranslator()
    feed(t, [text('hi')])
    expect(t.flush()).toEqual([{ type: 'text-end', id: 'id-1' }])
  })

  test('closes an open reasoning block', () => {
    const t = newTranslator()
    feed(t, [text('think', 'thought')])
    expect(t.flush()).toEqual([{ type: 'reasoning-end', id: 'id-1' }])
  })

  test('returns nothing when no block is open', () => {
    expect(newTranslator().flush()).toEqual([])
  })

  test('closes any open tool-input block', () => {
    const t = newTranslator()
    feed(t, [tool({ toolCallId: 't1', title: 'greet', text: 'a' })])
    expect(t.flush()).toEqual([{ type: 'tool-input-end', id: 't1' }])
  })
})

describe('tool_call — pending and in_progress', () => {
  test('first event opens tool-input-start with the title as toolName', () => {
    const t = newTranslator()
    const parts = feed(t, [
      tool({
        toolCallId: 't1',
        title: 'greet',
        text: '{"x":1}',
        status: 'pending',
      }),
    ])
    expect(parts as unknown[]).toEqual([
      {
        type: 'tool-input-start',
        id: 't1',
        toolName: 'greet',
        providerExecuted: true,
        dynamic: true,
      },
      { type: 'tool-input-delta', id: 't1', delta: '{"x":1}' },
    ])
  })

  test('falls back to "tool" when title is missing', () => {
    const t = newTranslator()
    const parts = feed(t, [tool({ toolCallId: 't1' })])
    const start = parts.find((p) => p.type === 'tool-input-start')
    expect(start as unknown).toEqual({
      type: 'tool-input-start',
      id: 't1',
      toolName: 'tool',
      providerExecuted: true,
      dynamic: true,
    })
  })

  test('subsequent updates only emit the new text suffix', () => {
    const t = newTranslator()
    const parts = feed(t, [
      tool({
        toolCallId: 't1',
        title: 'greet',
        text: '{"x":1',
        status: 'pending',
      }),
      tool({
        toolCallId: 't1',
        title: 'greet',
        text: '{"x":1,"y":2}',
        status: 'in_progress',
      }),
    ])
    const deltas = parts
      .filter((p) => p.type === 'tool-input-delta')
      .map((p) => p.delta)
    expect(deltas).toEqual(['{"x":1', ',"y":2}'])
  })

  test('event with no toolCallId is ignored', () => {
    const t = newTranslator()
    const parts = feed(t, [tool({ text: 'orphan' })])
    expect(parts).toEqual([])
  })

  test('tool_call closes any open text block before opening tool-input', () => {
    const t = newTranslator()
    const parts = feed(t, [
      text('hello'),
      tool({ toolCallId: 't1', title: 'greet', text: '{}' }),
    ])
    const types = parts.map((p) => p.type)
    expect(types).toEqual([
      'text-start',
      'text-delta',
      'text-end',
      'tool-input-start',
      'tool-input-delta',
    ])
  })

  test('does not emit a delta when text does not advance', () => {
    const t = newTranslator()
    const parts = feed(t, [
      tool({
        toolCallId: 't1',
        title: 'greet',
        text: 'abc',
        status: 'pending',
      }),
      tool({
        toolCallId: 't1',
        title: 'greet',
        text: 'abc',
        status: 'in_progress',
      }),
    ])
    const deltas = parts
      .filter((p) => p.type === 'tool-input-delta')
      .map((p) => p.delta)
    expect(deltas).toEqual(['abc'])
  })

  test('replaced input is not appended; the tool-call carries the new input', () => {
    const t = newTranslator()
    const parts = feed(t, [
      tool({
        toolCallId: 't1',
        title: 'greet',
        text: 'abc',
        status: 'pending',
      }),
      tool({
        toolCallId: 't1',
        title: 'greet',
        text: 'xyz',
        status: 'in_progress',
      }),
      tool({ toolCallId: 't1', title: 'greet', status: 'completed' }),
    ])
    const deltas = parts
      .filter((p) => p.type === 'tool-input-delta')
      .map((p) => p.delta)
    expect(deltas).toEqual(['abc'])
    const call = parts.find((p) => p.type === 'tool-call') as {
      input: string
    }
    expect(call.input).toBe('{"input":"xyz"}')
  })
})

describe('tool_call — a call that is still running', () => {
  /** The `tool-call` inputs, which move a step from "preparing" to "running". */
  const calls = (parts: LanguageModelV2StreamPart[]) =>
    parts.flatMap((p) => (p.type === 'tool-call' ? [p.input] : []))
  const types = (parts: LanguageModelV2StreamPart[]) => parts.map((p) => p.type)
  const command = { command: 'sleep 9' }

  test('is reported as soon as the agent says it is in progress', () => {
    const t = newTranslator()
    // Codex reports a command this way.
    const started = feed(t, [
      tool({
        toolCallId: 't1',
        title: 'sleep 9',
        status: 'in_progress',
        tag: 'tool_call',
        rawInput: command,
      }),
    ])
    expect(types(started)).toEqual([
      'tool-input-start',
      'tool-input-delta',
      'tool-input-end',
      'tool-call',
    ])
    expect(calls(started)).toEqual(['{"command":"sleep 9"}'])

    // Output that arrives meanwhile does not report the call again.
    const update = {
      toolCallId: 't1',
      title: 'tool call',
      tag: 'tool_call_update' as const,
    }
    expect(
      feed(t, [tool({ ...update, status: 'in_progress', text: 'line 1' })]),
    ).toEqual([])
    const ended = feed(t, [
      tool({ ...update, status: 'completed', rawOutput: 'done' }),
    ])
    expect(types(ended)).toEqual(['tool-result'])
  })

  test('is reported once its input arrives when the agent never says so', () => {
    const t = newTranslator()
    const update = (rawInput: unknown) =>
      tool({
        toolCallId: 't1',
        title: 'Terminal',
        tag: 'tool_call_update',
        rawInput,
      })
    // Claude Code keeps a call pending until its result.
    const pending = feed(t, [
      tool({
        toolCallId: 't1',
        title: 'Terminal',
        status: 'pending',
        tag: 'tool_call',
        rawInput: {},
      }),
    ])
    expect(types(pending)).toEqual(['tool-input-start'])
    expect(calls(feed(t, [update(command)]))).toEqual(['{"command":"sleep 9"}'])
    // It sends long inputs field by field: the last one is the complete one.
    const more = feed(t, [update({ ...command, timeout: 1 })])
    expect(types(more)).toEqual(['tool-call'])
    expect(calls(more)).toEqual(['{"command":"sleep 9","timeout":1}'])

    const ended = feed(t, [
      tool({
        toolCallId: 't1',
        title: 'tool call',
        status: 'completed',
        tag: 'tool_call_update',
        rawOutput: 'done',
      }),
    ])
    expect(types(ended)).toEqual(['tool-result'])
  })

  test('is not reported while its input has not arrived', () => {
    const t = newTranslator()
    const parts = feed(t, [
      tool({ toolCallId: 't1', title: 'Terminal', status: 'pending' }),
      tool({
        toolCallId: 't1',
        title: 'Terminal',
        status: 'pending',
        rawInput: {},
      }),
    ])
    expect(calls(parts)).toEqual([])
  })
})

describe('tool_call — acpx display summaries', () => {
  // acpx 0.19 sets `text` to a display line, "<title> (<status>): <detail>",
  // and forwards the agent's real input and output as rawInput / rawOutput.
  const acpx = (
    fields: Partial<Extract<AcpRuntimeEvent, { type: 'tool_call' }>>,
  ): AcpRuntimeEvent => ({ type: 'tool_call', text: '', ...fields })

  test('status updates do not pile up in the tool input', () => {
    const t = newTranslator()
    const parts = feed(t, [
      acpx({
        toolCallId: 't1',
        title: 'execute',
        status: 'pending',
        tag: 'tool_call',
        text: 'execute (pending)',
      }),
      acpx({
        toolCallId: 't1',
        title: 'execute',
        status: 'in_progress',
        tag: 'tool_call_update',
        text: 'execute (in_progress)',
      }),
      acpx({
        toolCallId: 't1',
        title: 'execute',
        status: 'completed',
        tag: 'tool_call_update',
        text: 'execute (completed): ok (click)',
      }),
    ])
    const deltas = parts
      .filter((p) => p.type === 'tool-input-delta')
      .map((p) => p.delta)
      .join('')
    expect(deltas).not.toContain('(pending)')
    expect(deltas).not.toContain('(in_progress)')
    const call = parts.find((p) => p.type === 'tool-call') as {
      input: string
    }
    expect(call.input).not.toContain('(pending)')
    const result = parts.find((p) => p.type === 'tool-result') as {
      result: unknown
    }
    expect(result.result).toBe('ok (click)')
  })

  test('a later title names the finished call; an update without one does not', () => {
    const t = newTranslator()
    const parts = feed(t, [
      // Claude Code opens a call before its input has arrived.
      tool({
        toolCallId: 't1',
        title: 'Terminal',
        status: 'pending',
        text: 'Terminal (pending)',
        rawInput: {},
        tag: 'tool_call',
      }),
      tool({
        toolCallId: 't1',
        title: 'git status',
        text: 'git status: git status',
        rawInput: { command: 'git status' },
        tag: 'tool_call_update',
      }),
      // acpx names an update without a title "tool call".
      tool({
        toolCallId: 't1',
        title: 'tool call',
        status: 'completed',
        text: 'tool call (completed): clean',
        rawOutput: 'clean',
        tag: 'tool_call_update',
      }),
    ])
    expect(parts).toEqual([
      {
        type: 'tool-input-start',
        id: 't1',
        toolName: 'Terminal',
        providerExecuted: true,
        dynamic: true,
      } as LanguageModelV2StreamPart,
      { type: 'tool-input-delta', id: 't1', delta: '{"command":"git status"}' },
      { type: 'tool-input-end', id: 't1' },
      {
        type: 'tool-call',
        toolCallId: 't1',
        toolName: 'git status',
        input: '{"command":"git status"}',
        providerExecuted: true,
        dynamic: true,
      } as LanguageModelV2StreamPart,
      {
        type: 'tool-result',
        toolCallId: 't1',
        toolName: 'git status',
        result: 'clean',
      },
    ])
  })

  test('rawInput and rawOutput are used as the call input and result', () => {
    const t = newTranslator()
    const parts = feed(t, [
      acpx({
        toolCallId: 't1',
        title: 'execute',
        status: 'pending',
        tag: 'tool_call',
        text: 'execute (pending)',
        rawInput: {},
      }),
      acpx({
        toolCallId: 't1',
        title: 'execute',
        status: 'in_progress',
        tag: 'tool_call_update',
        text: 'execute (in_progress): roo act',
        rawInput: { command: 'roo act', page: 3 },
      }),
      acpx({
        toolCallId: 't1',
        title: 'execute',
        status: 'completed',
        tag: 'tool_call_update',
        text: 'execute (completed): ok (click)',
        rawOutput: { output: 'ok (click)' },
      }),
    ])
    const call = parts.find((p) => p.type === 'tool-call') as {
      input: string
    }
    expect(JSON.parse(call.input)).toEqual({ command: 'roo act', page: 3 })
    const result = parts.find((p) => p.type === 'tool-result') as {
      result: unknown
    }
    expect(result.result).toBe('{"output":"ok (click)"}')
  })

  // Claude Code reports a screenshot in its own format in rawOutput, and as
  // ACP blocks in content.
  const screenshotEvent = (status: string) =>
    acpx({
      toolCallId: 't1',
      title: 'mcp__roo__screenshot',
      status,
      tag: 'tool_call_update',
      text: `mcp__roo__screenshot (${status}): Saved`,
      rawOutput: [
        { type: 'text', text: 'Saved' },
        {
          type: 'image',
          source: { type: 'base64', media_type: 'image/png', data: 'AAAA' },
        },
      ],
      content: [
        { type: 'content', content: { type: 'text', text: 'Saved' } },
        {
          type: 'content',
          content: { type: 'image', data: 'AAAA', mimeType: 'image/png' },
        },
      ],
    })

  test('a result with a picture keeps its content blocks', () => {
    const parts = feed(newTranslator(), [screenshotEvent('completed')])
    const result = parts.find((p) => p.type === 'tool-result')
    expect(result).toMatchObject({
      result: {
        content: [
          { type: 'text', text: 'Saved' },
          { type: 'image', data: 'AAAA', mimeType: 'image/png' },
        ],
      },
    })
  })

  test('a picture sent before the call completes is kept', () => {
    const parts = feed(newTranslator(), [
      screenshotEvent('in_progress'),
      acpx({ toolCallId: 't1', status: 'completed', tag: 'tool_call_update' }),
    ])
    const result = parts.find((p) => p.type === 'tool-result')
    expect(result).toMatchObject({
      result: { content: [{ type: 'text' }, { type: 'image', data: 'AAAA' }] },
    })
  })

  test('a failed result with a picture stays text, as errors are', () => {
    const parts = feed(newTranslator(), [screenshotEvent('failed')])
    const result = parts.find((p) => p.type === 'tool-result') as {
      result: unknown
      isError?: boolean
    }
    expect(result.isError).toBe(true)
    expect(typeof result.result).toBe('string')
  })
})

describe('tool_call — which report holds the result', () => {
  // The shapes acpx 0.19 makes of what agents send. An update carries only the
  // fields that changed, so the last one often has nothing but a status.
  const start = (
    fields: Partial<Extract<AcpRuntimeEvent, { type: 'tool_call' }>>,
  ) =>
    tool({
      toolCallId: 't1',
      title: 'npm test',
      status: 'in_progress',
      tag: 'tool_call',
      ...fields,
    })
  const update = (
    fields: Partial<Extract<AcpRuntimeEvent, { type: 'tool_call' }>>,
  ) =>
    tool({
      toolCallId: 't1',
      title: 'tool call',
      text: fields.status ? `tool call (${fields.status})` : 'tool call',
      tag: 'tool_call_update',
      ...fields,
    })
  const content = (value: string) => [
    {
      type: 'content' as const,
      content: { type: 'text' as const, text: value },
    },
  ]
  const outcome = (events: AcpRuntimeEvent[]) => {
    const part = feed(newTranslator(), events).find(
      (p) => p.type === 'tool-result',
    ) as { result: unknown; isError?: boolean }
    return { result: part.result, failed: part.isError === true }
  }
  const command = { command: 'npm test', cwd: '/proj' }

  test('a result sent before the final status is kept', () => {
    const early = [
      { content: content('the file text') },
      { rawOutput: 'the file text' },
      { status: 'in_progress', content: content('the file text') },
    ]
    for (const fields of early) {
      const events = [
        start({ rawInput: { path: '/a' }, text: 'npm test (in_progress): /a' }),
        update(fields),
      ]
      expect(outcome([...events, update({ status: 'completed' })])).toEqual({
        result: 'the file text',
        failed: false,
      })
      expect(outcome([...events, update({ status: 'failed' })])).toEqual({
        result: 'the file text',
        failed: true,
      })
    }
  })

  test('a later result replaces an earlier one', () => {
    expect(
      outcome([
        start({ rawInput: command }),
        update({ content: content('1 of 2') }),
        update({ content: content('1 of 2\n2 of 2') }),
        update({ status: 'completed' }),
      ]).result,
    ).toBe('1 of 2\n2 of 2')
    // Claude Code answers a silent command with an empty output.
    expect(
      outcome([
        start({ rawInput: command }),
        update({ content: content('Run the tests') }),
        update({ status: 'completed', rawOutput: '' }),
      ]).result,
    ).toBe('')
  })

  test('without a result the input is not shown as one', () => {
    const terminal = [{ type: 'terminal' as const, terminalId: 't1' }]
    const begin = start({
      rawInput: command,
      content: terminal,
      text: 'npm test (in_progress): npm test',
    })
    // Codex sends a command's output only in _meta, which acpx drops.
    expect(
      outcome([begin, update({}), update({ status: 'completed' })]),
    ).toEqual({ result: '', failed: false })
    expect(outcome([begin, update({}), update({ status: 'failed' })])).toEqual({
      result: 'No error details were received.',
      failed: true,
    })
  })

  test('real content wins over rawOutput metadata, as OpenCode sends it', () => {
    expect(
      outcome([
        start({
          rawInput: { command: 'echo SECRET-RESULT-42' },
          text: 'shell (in_progress): echo',
        }),
        update({
          title: 'shell',
          status: 'completed',
          rawOutput: {
            metadata: { status: 'completed', truncated: false, exit: 0 },
          },
          content: content('SECRET-RESULT-42\n'),
        }),
      ]).result,
    ).toBe('SECRET-RESULT-42\n')
    expect(
      outcome([
        start({ rawInput: { command: 'false' } }),
        update({
          title: 'shell',
          status: 'failed',
          rawOutput: { metadata: {}, error: 'exit 1' },
          content: content('command failed'),
        }),
      ]).result,
    ).toBe('command failed')
  })

  test('a placeholder in content does not hide a rawOutput result', () => {
    expect(
      outcome([
        start({ rawInput: { path: '/a.txt' } }),
        update({
          status: 'completed',
          rawOutput: 'the whole file',
          content: [{ type: 'diff', path: '/a.txt', newText: 'the new file' }],
        }),
      ]).result,
    ).toBe('the whole file')
    expect(
      outcome([
        start({ rawInput: { path: '/a.txt' } }),
        update({
          status: 'completed',
          content: [
            {
              type: 'content',
              content: {
                type: 'resource_link',
                uri: 'file:///a.txt',
                name: 'a.txt',
                title: 'a.txt',
              },
            },
          ],
        }),
      ]).result,
    ).toBe('a.txt')
  })

  test('a summary of the input is not taken for the result', () => {
    // acpx puts the input in `text` when an update has no output to summarise.
    expect(
      outcome([
        start({ rawInput: {} }),
        update({
          status: 'completed',
          rawInput: command,
          text: 'tool call (completed): npm test',
        }),
      ]).result,
    ).toBe('')
    // A call reported only once: `text` names its input, not its output.
    expect(
      outcome([
        start({
          status: 'completed',
          rawInput: command,
          content: content('ok'),
          text: 'npm test (completed): npm test',
        }),
      ]).result,
    ).toBe('ok')
  })

  test('content that describes the input is not kept as the result', () => {
    expect(
      outcome([
        start({ rawInput: {}, content: content('Look for the bug') }),
        update({
          rawInput: { prompt: 'Look for the bug' },
          content: content('Look for the bug'),
        }),
        update({ status: 'completed' }),
      ]).result,
    ).toBe('')
  })

  test('a long text result is saved whole', () => {
    const long = 'x'.repeat(2_000)
    expect(
      outcome([
        start({ rawInput: { path: '/a' } }),
        update({
          status: 'completed',
          content: content(long),
          text: `tool call (completed): ${long.slice(0, 499)}…`,
        }),
      ]).result,
    ).toBe(long)
  })

  test('a failed MCP tool shows its text, not raw output JSON', () => {
    expect(
      outcome([
        start({
          rawInput: { kind: 'click', ref: 'e12' },
          text: 'mcp__roo__act (in_progress): click',
        }),
        update({
          title: 'mcp__roo__act',
          status: 'failed',
          rawOutput: [{ type: 'text', text: 'No element e12' }],
          text: 'mcp__roo__act (failed): No element e12',
        }),
      ]),
    ).toEqual({ result: 'No element e12', failed: true })
  })

  test('a changed file is named when nothing else is reported', () => {
    expect(
      outcome([
        start({ rawInput: { path: '/a' } }),
        update({
          status: 'completed',
          content: [
            { type: 'diff', path: '/a', oldText: 'one', newText: 'two' },
          ],
          text: 'tool call (completed): diff /a',
        }),
      ]).result,
    ).toBe('diff /a')
  })
})

describe('tool_call — completed and failed', () => {
  test('completed emits tool-input-end + tool-call + tool-result', () => {
    const t = newTranslator()
    const parts = feed(t, [
      tool({
        toolCallId: 't1',
        title: 'greet',
        text: '{"name":"world"}',
        status: 'completed',
      }),
    ])
    const types = parts.map((p) => p.type)
    expect(types).toEqual([
      'tool-input-start',
      'tool-input-delta',
      'tool-input-end',
      'tool-call',
      'tool-result',
    ])
    expect(
      parts.flatMap((part) => {
        if ('id' in part) return [part.id]
        if ('toolCallId' in part) return [part.toolCallId]
        return []
      }),
    ).toEqual(['t1', 't1', 't1', 't1', 't1'])

    const call = parts.find((p) => p.type === 'tool-call')
    expect(call).toMatchObject({
      type: 'tool-call',
      toolCallId: 't1',
      toolName: 'greet',
      input: '{"name":"world"}',
      providerExecuted: true,
      dynamic: true,
    })

    const result = parts.find((p) => p.type === 'tool-result')
    expect(result).toMatchObject({
      type: 'tool-result',
      toolCallId: 't1',
      toolName: 'greet',
      result: '{"name":"world"}',
    })
    expect((result as { isError?: boolean }).isError).toBeUndefined()
  })

  test('failed emits the same parts but with isError on tool-result', () => {
    const t = newTranslator()
    const parts = feed(t, [
      tool({
        toolCallId: 't1',
        title: 'greet',
        text: 'oops',
        status: 'failed',
      }),
    ])
    const result = parts.find((p) => p.type === 'tool-result')
    expect(result).toMatchObject({ type: 'tool-result', isError: true })
  })

  test('terminal status without prior pending event still produces full lifecycle', () => {
    const t = newTranslator()
    const parts = feed(t, [
      tool({
        toolCallId: 't1',
        title: 'greet',
        text: 'done',
        status: 'completed',
      }),
    ])
    const types = parts.map((p) => p.type)
    expect(types).toEqual([
      'tool-input-start',
      'tool-input-delta',
      'tool-input-end',
      'tool-call',
      'tool-result',
    ])
  })

  test('after terminal, the tool id is forgotten so a re-use opens a new block', () => {
    const t = newTranslator()
    feed(t, [
      tool({
        toolCallId: 't1',
        title: 'greet',
        text: 'a',
        status: 'completed',
      }),
    ])
    const parts = feed(t, [
      tool({ toolCallId: 't1', title: 'greet', text: 'b', status: 'pending' }),
    ])
    const start = parts.find((p) => p.type === 'tool-input-start')
    expect(start).toBeDefined()
  })

  test('an update that arrives after the call finished changes nothing', () => {
    const t = newTranslator()
    feed(t, [
      tool({
        toolCallId: 't1',
        title: 'Terminal',
        rawInput: { command: 'ls' },
        status: 'completed',
        rawOutput: 'a',
        tag: 'tool_call_update',
      }),
      text('The folder '),
    ])
    // Claude Code reports its PostToolUse hook this way: no title, no status.
    const parts = feed(t, [
      tool({
        toolCallId: 't1',
        title: 'tool call',
        text: 'tool call',
        tag: 'tool_call_update',
      }),
      text('has one file.'),
    ])
    // The text that was being written is not split either.
    expect(parts).toEqual([
      { type: 'text-delta', id: 'id-1', delta: 'has one file.' },
    ])
    expect(t.flush()).toEqual([{ type: 'text-end', id: 'id-1' }])
  })

  test('a new tool_call may still reuse the id of a finished one', () => {
    const t = newTranslator()
    feed(t, [tool({ toolCallId: 't1', title: 'one', status: 'completed' })])
    const parts = feed(t, [
      tool({
        toolCallId: 't1',
        title: 'two',
        status: 'pending',
        tag: 'tool_call',
      }),
      tool({
        toolCallId: 't1',
        title: 'tool call',
        status: 'completed',
        rawOutput: 'b',
        tag: 'tool_call_update',
      }),
    ])
    expect(parts.map((p) => p.type)).toEqual([
      'tool-input-start',
      'tool-input-end',
      'tool-call',
      'tool-result',
    ])
    expect(parts.at(-1)).toMatchObject({ toolName: 'two', result: 'b' })
  })
})

describe('status — usage_update', () => {
  test('reports size as the context window, separately from token usage', () => {
    const t = newTranslator()
    const parts = feed(t, [
      status({ tag: 'usage_update', used: 100, size: 4096 }),
    ])
    expect(parts).toEqual([])

    const finishPart = t.finish({ result: { status: 'completed' } })
    expect(finishPart).toMatchObject({
      type: 'finish',
      finishReason: 'stop',
      usage: {
        inputTokens: undefined,
        outputTokens: undefined,
        totalTokens: 100,
        cachedInputTokens: undefined,
      },
      providerMetadata: {
        acpx: { contextWindow: 4096 },
      },
    })
  })

  test('non-usage status events emit nothing and leave usage at default', () => {
    const t = newTranslator()
    const parts = feed(t, [
      status({ tag: 'current_mode_update', text: 'auto' }),
      status({ tag: 'available_commands_update' }),
    ])
    expect(parts).toEqual([])

    const finishPart = t.finish({ result: { status: 'completed' } })
    expect(finishPart).toMatchObject({
      usage: {
        inputTokens: undefined,
        outputTokens: undefined,
        totalTokens: undefined,
      },
    })
  })

  test('multiple usage_update events overwrite earlier values', () => {
    const t = newTranslator()
    feed(t, [
      status({ tag: 'usage_update', used: 100 }),
      status({ tag: 'usage_update', used: 250, size: 8192 }),
    ])
    const finishPart = t.finish({ result: { status: 'completed' } }) as Extract<
      LanguageModelV2StreamPart,
      { type: 'finish' }
    >
    expect(finishPart.usage.totalTokens).toBe(250)
  })
})

describe('status — plan', () => {
  test('emits a self-contained reasoning block with [Plan] prefix', () => {
    const t = newTranslator()
    const parts = feed(t, [
      status({ tag: 'plan', text: '1. read file 2. fix bug 3. test' }),
    ])
    expect(parts).toEqual([
      { type: 'reasoning-start', id: 'id-1' },
      {
        type: 'reasoning-delta',
        id: 'id-1',
        delta: '[Plan] 1. read file 2. fix bug 3. test',
      },
      { type: 'reasoning-end', id: 'id-1' },
    ])
  })

  test('plan event with empty text emits nothing', () => {
    const t = newTranslator()
    const parts = feed(t, [status({ tag: 'plan', text: '' })])
    expect(parts).toEqual([])
  })

  test('plan event with whitespace-only text emits nothing', () => {
    const t = newTranslator()
    const parts = feed(t, [status({ tag: 'plan', text: '   \n\t  ' })])
    expect(parts).toEqual([])
  })

  test('plan text is trimmed before being embedded in the reasoning delta', () => {
    const t = newTranslator()
    const parts = feed(t, [status({ tag: 'plan', text: '  do the thing  ' })])
    const delta = parts.find((p) => p.type === 'reasoning-delta')
    expect(delta).toMatchObject({ delta: '[Plan] do the thing' })
  })

  test('plan during an open thought block does not disturb that block', () => {
    const t = newTranslator()
    const parts = feed(t, [
      text('thinking…', 'thought'),
      status({ tag: 'plan', text: 'I will look up X' }),
      text(' more thinking', 'thought'),
    ])
    const types = parts.map((p) => p.type)
    expect(types).toEqual([
      'reasoning-start',
      'reasoning-delta',
      'reasoning-start',
      'reasoning-delta',
      'reasoning-end',
      'reasoning-delta',
    ])
    const ids = parts.flatMap((p) => ('id' in p ? [p.id] : []))
    expect(new Set(ids).size).toBe(2)
  })

  test('multiple plan events each emit their own block', () => {
    const t = newTranslator()
    const parts = feed(t, [
      status({ tag: 'plan', text: 'first plan' }),
      status({ tag: 'plan', text: 'revised plan' }),
    ])
    const startIds = parts
      .filter((p) => p.type === 'reasoning-start')
      .map((p) => p.id)
    expect(startIds).toHaveLength(2)
    expect(new Set(startIds).size).toBe(2)
    const deltas = parts
      .filter((p) => p.type === 'reasoning-delta')
      .map((p) => p.delta)
    expect(deltas).toEqual(['[Plan] first plan', '[Plan] revised plan'])
  })

  test('shows the whole task list with ticks from entries', () => {
    const t = newTranslator()
    const parts = feed(t, [
      status({
        tag: 'plan',
        text: 'Step 1',
        entries: [
          { content: 'Step\n 1', status: 'completed' },
          { content: 'Step 2', status: 'in_progress' },
          { content: 'Step 3', status: 'pending' },
        ],
      }),
    ])
    expect(parts).toEqual([
      { type: 'reasoning-start', id: 'id-1' },
      {
        type: 'reasoning-delta',
        id: 'id-1',
        delta: '[Plan]\n\n- ✓ Step 1\n- → Step 2\n- ○ Step 3',
      },
      { type: 'reasoning-end', id: 'id-1' },
    ])
  })

  test('repeats the same plan only when it changes, and notes clearing once', () => {
    const t = newTranslator()
    const entries = [{ content: 'Step 1', status: 'pending' as const }]
    const parts = feed(t, [
      status({ tag: 'plan', text: 'Step 1', entries }),
      status({ tag: 'plan', text: 'Step 1', entries }),
      status({ tag: 'plan', text: 'updated', entries: [] }),
      status({ tag: 'plan', text: 'updated', entries: [] }),
    ])
    const deltas = parts
      .filter((p) => p.type === 'reasoning-delta')
      .map((p) => p.delta)
    expect(deltas).toEqual(['[Plan]\n\n- ○ Step 1', '[Plan] No tasks.'])
  })

  test('says nothing about an empty plan when there was none', () => {
    const t = newTranslator()
    expect(
      feed(t, [status({ tag: 'plan', text: 'updated', entries: [] })]),
    ).toEqual([])
  })

  test('plan does not advance currentBlock state, so a follow-up text opens its own text block', () => {
    const t = newTranslator()
    const parts = feed(t, [
      status({ tag: 'plan', text: 'I will…' }),
      text('hello'),
    ])
    expect(parts.map((p) => p.type)).toEqual([
      'reasoning-start',
      'reasoning-delta',
      'reasoning-end',
      'text-start',
      'text-delta',
    ])
  })
})

describe('error events', () => {
  test('produces an error part with an AcpxError instance', () => {
    const t = newTranslator()
    const parts = feed(t, [
      { type: 'error', message: 'boom', code: 'failure', retryable: true },
    ])
    expect(parts).toHaveLength(1)
    expect(parts[0]).toMatchObject({ type: 'error' })
    expect((parts[0] as { error: unknown }).error).toBeInstanceOf(AcpxError)
  })

  test('error event preserves runtime code and retryable flag', () => {
    const t = newTranslator()
    const parts = feed(t, [
      {
        type: 'error',
        message: 'rate limited',
        code: 'rate_limit',
        retryable: true,
      },
    ])
    const error = (parts[0] as { error: AcpxError }).error
    expect(error.code).toBe('rate_limit')
    expect(error.retryable).toBe(true)
  })
})

describe('done events', () => {
  test('emit nothing — terminal handled by finish()', () => {
    const t = newTranslator()
    expect(feed(t, [{ type: 'done', stopReason: 'end_turn' }])).toEqual([])
  })
})

describe('finish() — stop reason mapping', () => {
  let t: EventTranslator
  beforeEach(() => {
    t = newTranslator()
  })

  type Case = {
    label: string
    result: AcpRuntimeTurnResult
    finishReason: LanguageModelV2FinishReason
  }

  const cases: Case[] = [
    {
      label: 'completed + end_turn → stop',
      result: { status: 'completed', stopReason: 'end_turn' },
      finishReason: 'stop',
    },
    {
      label: 'completed + stop_sequence → stop',
      result: { status: 'completed', stopReason: 'stop_sequence' },
      finishReason: 'stop',
    },
    {
      label: 'completed + no stopReason → stop',
      result: { status: 'completed' },
      finishReason: 'stop',
    },
    {
      label: 'completed + max_tokens → length',
      result: { status: 'completed', stopReason: 'max_tokens' },
      finishReason: 'length',
    },
    {
      label: 'completed + tool_calls → tool-calls',
      result: { status: 'completed', stopReason: 'tool_calls' },
      finishReason: 'tool-calls',
    },
    {
      label: 'completed + tool_use → tool-calls',
      result: { status: 'completed', stopReason: 'tool_use' },
      finishReason: 'tool-calls',
    },
    {
      label: 'completed + unknown stopReason → unknown',
      result: { status: 'completed', stopReason: 'made_up' },
      finishReason: 'unknown',
    },
    {
      label: 'cancelled → other',
      result: { status: 'cancelled' },
      finishReason: 'other',
    },
    {
      label: 'failed → error',
      result: { status: 'failed', error: { message: 'boom', code: 'x' } },
      finishReason: 'error',
    },
  ]

  for (const { label, result, finishReason } of cases) {
    test(label, () => {
      const part = t.finish({ result }) as Extract<
        LanguageModelV2StreamPart,
        { type: 'finish' }
      >
      expect(part.finishReason).toBe(finishReason)
    })
  }

  test('failed result attaches errorCode/errorMessage to providerMetadata', () => {
    const part = t.finish({
      result: { status: 'failed', error: { message: 'boom', code: 'rate' } },
    }) as Extract<LanguageModelV2StreamPart, { type: 'finish' }>
    expect(part.providerMetadata).toEqual({
      acpx: { errorCode: 'rate', errorMessage: 'boom' },
    })
  })

  test('explicit usage option overrides accumulated usage', () => {
    feed(t, [status({ tag: 'usage_update', used: 1, size: 2 })])
    const usage: LanguageModelV2Usage = {
      inputTokens: 7,
      outputTokens: 8,
      totalTokens: 15,
    }
    const part = t.finish({
      result: { status: 'completed' },
      usage,
    }) as Extract<LanguageModelV2StreamPart, { type: 'finish' }>
    expect(part.usage).toEqual(usage)
  })
})

describe('EventTranslator — errorPartIfFailed', () => {
  test('returns [] for completed results', () => {
    const t = newTranslator()
    expect(
      t.errorPartIfFailed({ status: 'completed', stopReason: 'end_turn' }),
    ).toEqual([])
  })

  test('returns [] for cancelled results', () => {
    const t = newTranslator()
    expect(t.errorPartIfFailed({ status: 'cancelled' })).toEqual([])
  })

  test('returns one error part with mapped AcpxError for failed results', () => {
    const t = newTranslator()
    const acpError = { message: 'boom', code: 'rate_limit' }
    const parts = t.errorPartIfFailed({ status: 'failed', error: acpError })
    expect(parts).toHaveLength(1)
    const part = parts[0] as Extract<
      LanguageModelV2StreamPart,
      { type: 'error' }
    >
    expect(part.type).toBe('error')
    expect(part.error).toBeInstanceOf(AcpxError)
    const error = part.error as AcpxError
    expect(error.code).toBe('rate_limit')
    expect(error.message).toBe('boom')
    expect(error.cause).toBe(acpError)
  })
})

describe('asJsonInput', () => {
  test('keeps JSON and wraps plain text', async () => {
    const { asJsonInput } = await import('../../src/convert-events')
    expect(asJsonInput('{"a":1}')).toBe('{"a":1}')
    expect(asJsonInput('ls -la')).toBe('{"input":"ls -la"}')
    expect(asJsonInput('')).toBe('')
  })
})

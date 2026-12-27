import { describe, expect, it } from 'bun:test'
import { STOPPED_TOOL_ERROR_TEXT } from '@roo/shared/constants/tool-results'
import type { UIMessage } from 'ai'
import type { ExecutionStepRecord } from '@/lib/execution-history/types'
import { buildForkHint } from './conversation-branch'
import {
  buildRunTimeline,
  extractCacheNote,
  extractCacheSteps,
  extractToolImages,
  formatDuration,
  summarizeToolArgs,
} from './run-timeline'

const PNG = 'iVBORw0KGgo='

function toolPart(
  toolCallId: string,
  name: string,
  state: string,
  extra: Record<string, unknown> = {},
) {
  return {
    type: `tool-${name}`,
    toolCallId,
    state,
    input: { url: 'https://example.com', waitMs: 100 },
    ...extra,
  } as unknown as UIMessage['parts'][number]
}

describe('buildRunTimeline', () => {
  it('shows a tool result that reports an error as failed, with its text', () => {
    const [turn] = buildRunTimeline([
      {
        id: 'a1',
        role: 'assistant',
        parts: [
          toolPart('t1', 'navigate', 'output-available', {
            output: {
              content: [{ type: 'text', text: 'navigate failed' }],
              isError: true,
            },
          }),
          toolPart('t2', 'filesystem_read', 'output-available', {
            output: { text: 'File not found', isError: true },
          }),
          toolPart('t3', 'navigate', 'output-available', {
            output: { content: [{ type: 'text', text: 'ok' }], isError: false },
          }),
        ],
      },
    ])
    expect(
      turn?.entries.map(({ status, errorText }) => [status, errorText]),
    ).toEqual([
      ['error', 'navigate failed'],
      ['error', 'File not found'],
      ['done', undefined],
    ])
  })

  it('groups tool calls by turn with status, timing and images', () => {
    const messages: UIMessage[] = [
      { id: 'u1', role: 'user', parts: [{ type: 'text', text: 'open it' }] },
      {
        id: 'a1',
        role: 'assistant',
        parts: [
          toolPart('t1', 'navigate_page', 'output-available'),
          toolPart('t2', 'take_screenshot', 'output-available', {
            output: { content: [{ type: 'text', text: '[image omitted]' }] },
          }),
          toolPart('n1', 'suggest_schedule', 'output-available'),
          { type: 'text', text: 'done' },
        ],
      },
      { id: 'u2', role: 'user', parts: [{ type: 'text', text: 'click' }] },
      {
        id: 'a2',
        role: 'assistant',
        parts: [
          toolPart('t3', 'click', 'output-error', { errorText: 'no element' }),
          toolPart('t4', 'type_text', 'input-available'),
        ],
      },
    ]
    const stored: UIMessage[] = [
      {
        id: 'server-a1',
        role: 'assistant',
        parts: [
          toolPart('t2', 'take_screenshot', 'output-available', {
            output: {
              content: [{ type: 'image', data: PNG, mimeType: 'image/png' }],
            },
          }),
        ],
      },
    ]
    const steps = [
      {
        id: 't1',
        startedAt: '2026-01-01T00:00:00.000Z',
        completedAt: '2026-01-01T00:00:01.500Z',
      },
    ] as ExecutionStepRecord[]

    const turns = buildRunTimeline(messages, stored, steps, true)
    expect(turns.map((turn) => turn.promptText)).toEqual(['open it', 'click'])
    expect(turns[0]?.entries.map((entry) => entry.toolName)).toEqual([
      'navigate_page',
      'take_screenshot',
    ])
    expect(turns[0]?.entries[0]).toMatchObject({
      status: 'done',
      durationMs: 1500,
      startedAt: '2026-01-01T00:00:00.000Z',
      argsSummary: 'url: https://example.com, waitMs: 100',
    })
    // The live copy was stripped; the stored copy still has the screenshot.
    expect(turns[0]?.entries[1]?.images).toEqual([
      { mediaType: 'image/png', src: `data:image/png;base64,${PNG}` },
    ])
    expect(turns[1]?.entries.map((entry) => entry.status)).toEqual([
      'error',
      'running',
    ])
    expect(turns[1]?.entries[0]?.errorText).toBe('no element')
    expect(turns[1]?.userMessage?.id).toBe('u2')
  })

  it("reads Codex's calls to MCP tools like any other agent's", () => {
    const url = 'https://shop.example/cart'
    // Codex wraps the arguments, and its result is saved as JSON text.
    const codexPart = (
      toolCallId: string,
      tool: string,
      args: unknown,
      result: unknown,
    ) => ({
      type: 'dynamic-tool',
      toolCallId,
      toolName: `roo: ${tool}`,
      state: 'output-available',
      input: { server: 'roo', tool, arguments: args },
      output: JSON.stringify({ result, error: null }),
    })
    const messages = [
      { id: 'u', role: 'user', parts: [{ type: 'text', text: 'go' }] },
      {
        id: 'a',
        role: 'assistant',
        parts: [
          codexPart('t1', 'navigate', { url }, { content: [] }),
          codexPart('t2', 'screenshot', null, {
            content: [
              { type: 'text', text: 'Saved' },
              { type: 'image', data: PNG, mimeType: 'image/png' },
            ],
            structuredContent: null,
          }),
          codexPart(
            't3',
            'act',
            { kind: 'click' },
            {
              content: [{ type: 'text', text: 'ok\n[cache hit] Click "Save"' }],
            },
          ),
        ],
      },
    ] as unknown as UIMessage[]

    const [turn] = buildRunTimeline(messages)
    expect(turn.entries.map((entry) => entry.argsSummary)).toEqual([
      `url: ${url}`,
      '',
      'kind: click',
    ])
    expect(turn.entries[1].images).toEqual([
      { mediaType: 'image/png', src: `data:image/png;base64,${PNG}` },
    ])
    expect(turn.entries[2].cacheSteps).toEqual([
      { status: 'hit', label: 'Click "Save"' },
    ])
    // The saved copy fills in a picture the live one no longer has.
    const [live, answer] = structuredClone(messages)
    Object.assign(answer.parts[1], { output: '{"result":{"content":[]}}' })
    const [restored] = buildRunTimeline([live, answer], messages)
    expect(restored.entries[1].images).toHaveLength(1)
  })

  it('hides a nudge run through tool_run and names the tool that ran', () => {
    const [turn] = buildRunTimeline([
      { id: 'u', role: 'user', parts: [{ type: 'text', text: 'schedule' }] },
      {
        id: 'a',
        role: 'assistant',
        parts: [
          toolPart('t1', 'navigate', 'output-available'),
          toolPart('t2', 'tool_run', 'output-available', {
            input: {
              name: 'suggest_schedule',
              input: {
                query: 'check mail daily',
                suggestedName: 'Morning mail',
                scheduleType: 'daily',
              },
            },
            output: {
              content: [
                {
                  type: 'text',
                  text: JSON.stringify({
                    type: 'schedule_suggestion',
                    query: 'check mail daily',
                    suggestedName: 'Morning mail',
                    scheduleType: 'daily',
                    scheduleTime: '09:00',
                  }),
                },
              ],
              isError: false,
            },
          }),
          toolPart('t3', 'tool_run', 'output-available', {
            input: { name: 'take_screenshot', input: { fullPage: true } },
            output: { content: [{ type: 'text', text: 'Saved' }] },
          }),
        ],
      },
    ] as unknown as UIMessage[])
    expect(turn?.entries.map((entry) => entry.toolName)).toEqual([
      'navigate',
      'take_screenshot',
    ])
    expect(turn?.entries[1]?.argsSummary).toBe('fullPage: true')
  })

  it('uses the real request behind a resume note and skips server notes', () => {
    const note = (
      id: string,
      metadata: Record<string, unknown>,
      text: string,
    ) => ({
      id,
      role: 'user' as const,
      metadata,
      parts: [{ type: 'text' as const, text }],
    })
    const messages: UIMessage[] = [
      { id: 'u1', role: 'user', parts: [{ type: 'text', text: 'open it' }] },
      {
        id: 'a1',
        role: 'assistant',
        parts: [toolPart('t1', 'navigate', 'output-available')],
      },
      note('r1', { runResumed: true }, '[Roo restarted while you were work'),
      {
        id: 'a2',
        role: 'assistant',
        parts: [toolPart('t2', 'navigate', 'output-available')],
      },
      note('c1', { turnContinued: true }, 'Your previous reply was cut off'),
      note('m1', { accessModeChanged: true }, 'The access mode changed'),
      {
        id: 'a3',
        role: 'assistant',
        parts: [toolPart('t3', 'navigate', 'output-available')],
      },
      note(
        'r2',
        { runResumed: true, request: 'check my orders' },
        '[Roo restarted while you were working]',
      ),
      {
        id: 'a4',
        role: 'assistant',
        parts: [toolPart('t4', 'navigate', 'output-available')],
      },
    ]
    const turns = buildRunTimeline(messages)
    expect(turns.map((turn) => turn.promptText)).toEqual([
      'open it',
      'check my orders',
    ])
    expect(turns[0]?.entries.map((entry) => entry.toolCallId)).toEqual([
      't1',
      't2',
      't3',
    ])
    expect(turns[1]?.entries.map((entry) => entry.toolCallId)).toEqual(['t4'])
    expect(turns[1]?.userMessage?.id).toBe('r2')
  })

  it('shows an unfinished tool as stopped once the chat is not running', () => {
    const messages = [
      { id: 'u', role: 'user', parts: [{ type: 'text', text: 'go' }] },
      {
        id: 'a',
        role: 'assistant',
        parts: [toolPart('t1', 'navigate', 'input-available')],
      },
    ] as unknown as UIMessage[]
    expect(
      buildRunTimeline(messages, [], [], true)[0]?.entries[0]?.status,
    ).toBe('running')
    expect(
      buildRunTimeline(messages, [], [], false)[0]?.entries[0]?.status,
    ).toBe('stopped')
  })

  it('leaves other tools with such fields and unreadable results alone', () => {
    const input = { server: 'db1', tool: 'psql', arguments: { url: 'x' } }
    const part = (toolCallId: string, toolName: string, output: string) => ({
      type: 'dynamic-tool',
      toolCallId,
      toolName,
      state: 'output-available',
      input,
      output,
    })
    const [turn] = buildRunTimeline([
      {
        id: 'a',
        role: 'assistant',
        parts: [
          part('t1', 'connect', '{"result":{"content":[]}}'),
          part('t2', 'db1: psql', '{"result":{"content":[{"type":"ima'),
          part('t3', 'db1: psql', 'null'),
        ],
      },
    ] as unknown as UIMessage[])
    expect(turn.entries.map((entry) => entry.argsSummary)).toEqual([
      'server: db1, tool: psql, arguments: {"url":"x"}',
      'url: x',
      'url: x',
    ])
    expect(turn.entries.flatMap((entry) => entry.images)).toEqual([])
  })
})

describe('timeline helpers', () => {
  it('summarizes arguments with well-known keys first and truncation', () => {
    expect(
      summarizeToolArgs({ extra: 'x'.repeat(200), selector: '#go', tabId: 3 }),
    ).toMatch(/^selector: #go, tabId: 3, extra: x+…/)
    expect(summarizeToolArgs(undefined)).toBe('')
    expect(summarizeToolArgs('plain')).toBe('plain')
  })

  it('accepts MCP image blocks and AI SDK media parts', () => {
    expect(
      extractToolImages({
        type: 'content',
        value: [{ type: 'media', data: PNG, mediaType: 'image/jpeg' }],
      }),
    ).toEqual([
      { mediaType: 'image/jpeg', src: `data:image/jpeg;base64,${PNG}` },
    ])
    expect(extractToolImages('nope')).toEqual([])
  })

  it('formats durations', () => {
    expect(formatDuration(undefined)).toBe('')
    expect(formatDuration(420)).toBe('420 ms')
    expect(formatDuration(2_340)).toBe('2.3 s')
    expect(formatDuration(125_000)).toBe('2m 5s')
    expect(formatDuration(59_970)).toBe('1m 0s')
    expect(formatDuration(119_700)).toBe('2m 0s')
  })
})

describe('buildForkHint', () => {
  it('locates a message by role, text and same-role position', () => {
    const messages: UIMessage[] = [
      { id: 'u1', role: 'user', parts: [{ type: 'text', text: 'again' }] },
      { id: 'a1', role: 'assistant', parts: [{ type: 'text', text: 'ok' }] },
      {
        id: 'u2',
        role: 'user',
        parts: [{ type: 'text', text: '  again\n\n' }],
      },
    ]
    expect(buildForkHint(messages, messages[2] as UIMessage)).toEqual({
      role: 'user',
      text: 'again',
      occurrence: 1,
    })
    expect(
      buildForkHint(messages, { id: 'x', role: 'user', parts: [] }),
    ).toBeUndefined()
  })

  it('shows a tool cut short by Stop as stopped, not failed', () => {
    const messages = [
      { id: 'u', role: 'user', parts: [{ type: 'text', text: 'go' }] },
      {
        id: 'a',
        role: 'assistant',
        parts: [
          toolPart('t1', 'navigate', 'output-error', {
            errorText: STOPPED_TOOL_ERROR_TEXT,
          }),
          toolPart('t2', 'navigate', 'output-error', { errorText: 'boom' }),
        ],
      },
    ] as unknown as UIMessage[]
    const [turn] = buildRunTimeline(messages)
    expect(turn.entries.map((entry) => entry.status)).toEqual([
      'stopped',
      'error',
    ])
  })
})

describe('extractCacheSteps', () => {
  it('reads playbook_replay steps from structured content', () => {
    expect(
      extractCacheSteps({
        content: [{ type: 'text', text: 'Replayed' }],
        structuredContent: {
          replay: {
            steps: [
              { index: 0, label: 'Click button "Save"', status: 'hit' },
              { index: 1, label: 'Press Enter', status: 'healed' },
              { index: 2, label: 'junk', status: 'other' },
            ],
          },
        },
      }),
    ).toEqual([
      { status: 'hit', label: 'Click button "Save"' },
      { status: 'healed', label: 'Press Enter' },
    ])
  })

  it('falls back to [cache …] lines when structured content was dropped', () => {
    expect(
      extractCacheSteps({
        content: [
          {
            type: 'text',
            text: 'ok (click)\n[cache model] recorded as cached step 3',
          },
        ],
      }),
    ).toEqual([{ status: 'model', label: 'recorded as cached step 3' }])
    expect(
      extractCacheSteps({ content: [{ type: 'text', text: 'ok' }] }),
    ).toEqual([])
    expect(extractCacheSteps(undefined)).toEqual([])
  })
})

describe('extractCacheNote', () => {
  it('marks a replay of steps saved from an earlier visit', () => {
    expect(
      extractCacheNote({
        content: [{ type: 'text', text: 'Reused steps' }],
        structuredContent: { replay: { source: 'site_recipe', steps: [] } },
      }),
    ).toBe('Reused steps from a previous visit')
    expect(
      extractCacheNote({
        content: [
          {
            type: 'text',
            text: 'Reused steps from a previous visit to https://shop.test (recipe "r1"):',
          },
        ],
      }),
    ).toBe('Reused steps from a previous visit')
  })

  it('leaves playbook replays and other calls alone', () => {
    expect(
      extractCacheNote({
        content: [{ type: 'text', text: 'Replayed playbook "x"' }],
        structuredContent: { replay: { steps: [] } },
      }),
    ).toBeUndefined()
    expect(extractCacheNote(undefined)).toBeUndefined()
  })

  it('reads a chat with messages of an older version, without parts', () => {
    const old = [
      { id: 'u', role: 'user' },
      { id: 'a', role: 'assistant' },
    ] as unknown as UIMessage[]
    const [turn] = buildRunTimeline(old, old)
    expect(turn).toMatchObject({ promptText: '', entries: [] })
  })
})

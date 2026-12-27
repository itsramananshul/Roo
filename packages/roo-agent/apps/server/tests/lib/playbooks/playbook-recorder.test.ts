import { describe, expect, test } from 'bun:test'
import { diffSnapshots } from '@roo/browser-core/core/snapshot/diff'
import type { UIMessage } from 'ai'
import {
  buildPlaybookFromConversation,
  normalizeToolName,
  recordPlaybookFromMessages,
  redactUrl,
} from '../../../src/lib/playbooks/playbook-recorder'

const SNAPSHOT = [
  '- main',
  '  - textbox "Email" [ref=e1]',
  '  - textbox "Password" [ref=e2]',
  '  - button "Sign in" [ref=e3]',
  '  - searchbox "Search expenses" [ref=e4]',
  '  - textbox "Notes" [ref=e5]',
].join('\n')

function mcpOutput(text: string) {
  return { content: [{ type: 'text', text }] }
}

/** A native run: typed `tool-<name>` parts. */
const NATIVE_RUN: UIMessage[] = [
  {
    id: 'u1',
    role: 'user',
    parts: [
      { type: 'text', text: 'File my weekly expense report.\nUse Concur.' },
    ],
  },
  {
    id: 'a1',
    role: 'assistant',
    parts: [
      { type: 'step-start' },
      {
        type: 'tool-navigate',
        toolCallId: 't1',
        state: 'output-available',
        input: {
          page: 1,
          action: 'url',
          url: 'https://concur.example.com/login?next=/home&token=abc123secret',
        },
        output: mcpOutput(SNAPSHOT),
      },
      {
        type: 'tool-snapshot',
        toolCallId: 't2',
        state: 'output-available',
        input: { page: 1 },
        output: mcpOutput(SNAPSHOT),
      },
      {
        type: 'tool-snapshot',
        toolCallId: 't3',
        state: 'output-available',
        input: { page: 1 },
        output: mcpOutput(SNAPSHOT),
      },
      {
        type: 'tool-act',
        toolCallId: 't4',
        state: 'output-available',
        input: { page: 1, kind: 'fill', ref: 'e1', value: 'me@example.com' },
        output: mcpOutput('ok'),
      },
      {
        type: 'tool-act',
        toolCallId: 't5',
        state: 'output-available',
        input: { page: 1, kind: 'click', ref: 'e2' },
        output: mcpOutput('ok'),
      },
      {
        type: 'tool-act',
        toolCallId: 't6',
        state: 'output-available',
        // Typed into the focused password field: must never be recorded.
        input: { page: 1, kind: 'type', text: 'Correct-Horse-9' },
        output: mcpOutput('ok'),
      },
      {
        type: 'tool-act',
        toolCallId: 't7',
        state: 'output-error',
        input: { page: 1, kind: 'click', ref: 'e99' },
        errorText: 'no such ref',
      },
      {
        type: 'tool-act',
        toolCallId: 't8',
        state: 'output-available',
        input: { page: 1, kind: 'click', ref: 'e3' },
        output: mcpOutput('ok'),
      },
      {
        type: 'tool-screenshot',
        toolCallId: 't9',
        state: 'output-available',
        input: { page: 1 },
        output: mcpOutput('image'),
      },
      {
        type: 'tool-act',
        toolCallId: 't10',
        state: 'output-available',
        input: {
          page: 1,
          kind: 'fill',
          fields: [
            { ref: 'e4', value: 'October travel' },
            { ref: 'e5', value: 'my api key is sk-ant-FAKEFAKEFAKEFAKEFAKE00' },
          ],
        },
        output: mcpOutput('ok'),
      },
      {
        type: 'tool-act',
        toolCallId: 't11',
        state: 'output-available',
        input: { page: 1, kind: 'press', key: 'Enter' },
        output: mcpOutput('ok'),
      },
      {
        type: 'tool-playbook_list',
        toolCallId: 't12',
        state: 'output-available',
        input: {},
        output: mcpOutput('none'),
      },
      { type: 'text', text: 'Submitted the October travel report.' },
    ],
  },
  {
    id: 'u2',
    role: 'user',
    parts: [{ type: 'text', text: 'Also download the PDF' }],
  },
  {
    id: 'a2',
    role: 'assistant',
    parts: [
      {
        type: 'tool-tabs',
        toolCallId: 't13',
        state: 'output-available',
        input: { action: 'new', url: 'https://concur.example.com/reports' },
        output: mcpOutput('opened'),
      },
      { type: 'text', text: 'Downloaded it.' },
    ],
  },
] as unknown as UIMessage[]

/** An ACP run: `dynamic-tool` parts with MCP-prefixed names. */
const ACP_RUN: UIMessage[] = [
  {
    id: 'u1',
    role: 'user',
    parts: [{ type: 'text', text: 'Search GitHub for bun issues' }],
  },
  {
    id: 'a1',
    role: 'assistant',
    parts: [
      {
        type: 'dynamic-tool',
        toolName: 'mcp__roo__navigate',
        toolCallId: 'd1',
        state: 'output-available',
        input: { page: 2, url: 'https://github.com/issues' },
        output: mcpOutput('- searchbox "Search issues" [ref=e7]'),
      },
      {
        type: 'dynamic-tool',
        toolName: 'mcp__roo__act',
        toolCallId: 'd2',
        state: 'output-available',
        input: { page: 2, kind: 'fill', ref: 'e7', value: 'bun crash' },
        output: mcpOutput('ok'),
      },
      {
        type: 'dynamic-tool',
        toolName: 'mcp__roo__some_new_tool',
        toolCallId: 'd3',
        state: 'output-available',
        input: { page: 2, query: 'x', password: 'hunter2!' },
        output: mcpOutput('ok'),
      },
    ],
  },
] as unknown as UIMessage[]

describe('playbook recorder', () => {
  test('records a native run as readable, redacted steps', () => {
    const recorded = recordPlaybookFromMessages(NATIVE_RUN)
    expect(recorded.name).toBe('File my weekly expense report')
    expect(recorded.description).toBe(
      'File my weekly expense report. Use Concur.',
    )
    expect(recorded.steps).toBe(
      [
        '## Request',
        '',
        'File my weekly expense report. Use Concur.',
        '',
        '## Steps',
        '',
        '1. Open https://concur.example.com/login?next=%2Fhome&token=[redacted]',
        '2. Look at the page (×2)',
        '3. Fill the textbox "Email" with "me@example.com"',
        '4. Click the textbox "Password"',
        '5. Type [redacted] into the textbox "Password"',
        '6. Click the button "Sign in"',
        '7. Look at the page',
        '8. Fill the searchbox "Search expenses" with "October travel"; the textbox "Notes" with [redacted]',
        '9. Press Enter',
        `10. Follow the user's follow-up: "Also download the PDF"`,
        '11. Open a new tab at https://concur.example.com/reports',
        '',
        '## Expected outcome',
        '',
        'Downloaded it.',
      ].join('\n'),
    )
    expect(recorded.actionCount).toBe(8)
    expect(recorded.steps).not.toContain('Correct-Horse-9')
    expect(recorded.steps).not.toContain('abc123secret')
    expect(recorded.steps).not.toContain('sk-ant-')
  })

  test('records the real action when a small model ran it through tool_run', () => {
    const recorded = recordPlaybookFromMessages([
      { id: 'u', role: 'user', parts: [{ type: 'text', text: 'Sign in' }] },
      {
        id: 'a',
        role: 'assistant',
        parts: [
          {
            type: 'tool-snapshot',
            toolCallId: 's',
            state: 'output-available',
            input: { page: 1 },
            output: mcpOutput(SNAPSHOT),
          },
          {
            type: 'tool-tool_run',
            toolCallId: 't1',
            state: 'output-available',
            input: {
              name: 'act',
              input: { page: 1, kind: 'click', ref: 'e3' },
            },
            output: mcpOutput('ok'),
          },
          {
            type: 'tool-tool_run',
            toolCallId: 't2',
            state: 'output-available',
            input: {
              name: 'act',
              input: {
                page: 1,
                kind: 'fill',
                ref: 'e2',
                value: 'Correct-Horse-9',
              },
            },
            output: mcpOutput('ok'),
          },
        ],
      },
    ] as unknown as UIMessage[])
    expect(recorded.steps).toContain('Click the button "Sign in"')
    expect(recorded.steps).toContain(
      'Fill the textbox "Password" with [redacted]',
    )
    expect(recorded.steps).not.toContain('tool_run')
    expect(recorded.steps).not.toContain('Correct-Horse-9')
  })

  test('stops at the given message', () => {
    const recorded = recordPlaybookFromMessages(NATIVE_RUN, 'a1')
    expect(recorded.steps).not.toContain('Also download the PDF')
    expect(recorded.steps).toContain(
      '## Expected outcome\n\nSubmitted the October travel report.',
    )
  })

  test('normalizes ACP dynamic tools and redacts unknown tool args', () => {
    const recorded = recordPlaybookFromMessages(ACP_RUN)
    expect(recorded.steps).toContain('1. Open https://github.com/issues')
    expect(recorded.steps).toContain(
      '2. Fill the searchbox "Search issues" with "bun crash"',
    )
    expect(recorded.steps).toContain('3. Use `some_new_tool` (query="x"')
    expect(recorded.steps).not.toContain('hunter2')
  })

  test("redacts secrets in the title of a coding agent's step", () => {
    const steps = [
      {
        toolName: 'Fetch https://api.example/me?token=abc123secret',
        input: { url: 'https://api.example/me?token=abc123secret' },
      },
      { toolName: 'Search "Tr0ub4dor&3"', input: { query: 'Tr0ub4dor&3' } },
      {
        toolName: 'echo `date`\ncurl -H "x-api-key: sk-ant-REDACTED"',
        input: {
          command: 'echo `date`\ncurl -H "x-api-key: sk-ant-REDACTED"\n',
        },
      },
    ]
    const recorded = recordPlaybookFromMessages([
      { id: 'u', role: 'user', parts: [{ type: 'text', text: 'Go' }] },
      {
        id: 'a',
        role: 'assistant',
        parts: steps.map((step, index) => ({
          type: 'dynamic-tool',
          toolCallId: `s${index}`,
          state: 'output-available',
          output: 'ok',
          ...step,
        })),
      },
    ] as unknown as UIMessage[])
    expect(recorded.steps).toContain(
      [
        '1. Use `Fetch https://api.example/me?token=[redacted]` (url="https://api.example/me?token=[redacted]")',
        '2. Use `Search "[redacted]"` (query=[redacted])',
        '3. Use `[redacted]` (command=[redacted])',
      ].join('\n'),
    )
  })

  test('leaves out a failed tool call the run moved past', () => {
    const recorded = recordPlaybookFromMessages([
      { id: 'u', role: 'user', parts: [{ type: 'text', text: 'Open it' }] },
      {
        id: 'a',
        role: 'assistant',
        parts: [
          {
            type: 'dynamic-tool',
            toolName: 'act',
            toolCallId: 'failed',
            state: 'output-available',
            input: { page: 1, kind: 'click', ref: 'e1' },
            output: {
              isError: true,
              content: [{ type: 'text', text: 'Element is covered' }],
            },
          },
          {
            type: 'tool-navigate',
            toolCallId: 'ok',
            state: 'output-available',
            input: { page: 1, url: 'https://example.com/ok' },
            output: mcpOutput('ok'),
          },
        ],
      },
    ] as unknown as UIMessage[])
    expect(recorded.steps).toContain('1. Open https://example.com/ok')
    expect(recorded.steps).not.toContain('Click')
    expect(recorded.actionCount).toBe(1)
  })

  test('a run with no actions still yields a usable playbook', () => {
    const recorded = recordPlaybookFromMessages([
      { id: 'u', role: 'user', parts: [{ type: 'text', text: 'Hi' }] },
    ] as UIMessage[])
    expect(recorded.name).toBe('Hi')
    expect(recorded.actionCount).toBe(0)
    expect(recorded.steps).toContain('No browser actions were recorded')
  })

  test('keeps every step of a long run (no step cap)', () => {
    const parts = Array.from({ length: 400 }, (_, index) => ({
      type: 'tool-navigate',
      toolCallId: `n${index}`,
      state: 'output-available',
      input: { page: 1, action: 'url', url: `https://example.com/p/${index}` },
      output: mcpOutput('ok'),
    }))
    const recorded = recordPlaybookFromMessages([
      { id: 'u', role: 'user', parts: [{ type: 'text', text: 'Visit all' }] },
      { id: 'a', role: 'assistant', parts },
    ] as unknown as UIMessage[])
    expect(recorded.actionCount).toBe(400)
    expect(recorded.steps).toContain('400. Open https://example.com/p/399')
    expect(recorded.steps).not.toContain('omitted')
  })

  test('knows a field that an action made appear, and hides its password', () => {
    const before =
      '- main\n  - button "Next" [ref=e1]\n  - link "Help" [ref=e2]'
    const after = [
      '- main',
      '  - button "Next" [ref=e1]',
      '  - textbox "Password" [ref=e7]',
      '  - button "Sign in" [ref=e8]',
      '  - link "Get help" [ref=e2]',
    ].join('\n')
    const act = (input: object, text = 'ok') => ({
      type: 'tool-act',
      toolCallId: JSON.stringify(input),
      state: 'output-available',
      input: { page: 1, ...input },
      output: mcpOutput(text),
    })
    const recorded = recordPlaybookFromMessages([
      { id: 'u', role: 'user', parts: [{ type: 'text', text: 'Sign in' }] },
      {
        id: 'a',
        role: 'assistant',
        parts: [
          {
            type: 'tool-snapshot',
            toolCallId: 's',
            state: 'output-available',
            input: { page: 1 },
            output: mcpOutput(before),
          },
          act(
            { kind: 'click', ref: 'e1' },
            `ok (click)\n${diffSnapshots(before, after).text}`,
          ),
          act({ kind: 'fill', ref: 'e7', value: 'sunflower22' }),
          act({ kind: 'click', ref: 'e8' }),
          act({ kind: 'click', ref: 'e2' }),
        ],
      },
    ] as unknown as UIMessage[])
    expect(recorded.steps).not.toContain('sunflower22')
    expect(recorded.steps).toContain(
      'Fill the textbox "Password" with [redacted]',
    )
    expect(recorded.steps).toContain('Click the button "Sign in"')
    expect(recorded.steps).toContain('Click the link "Get help"')
  })

  test('keeps no password typed into a field its label does not give away', () => {
    const act = (input: Record<string, unknown>, output = 'ok') => ({
      type: 'tool-act',
      toolCallId: `t${Math.random()}`,
      state: 'output-available',
      input: { page: 1, ...input },
      output: mcpOutput(output),
    })
    const held = '(password) now holds 6 characters.'
    const { steps } = recordPlaybookFromMessages([
      { id: 'u', role: 'user', parts: [{ type: 'text', text: 'Sign in' }] },
      {
        id: 'a',
        role: 'assistant',
        parts: [
          {
            type: 'tool-snapshot',
            toolCallId: 's',
            state: 'output-available',
            input: { page: 1 },
            output: mcpOutput(SNAPSHOT),
          },
          act({ kind: 'click', ref: 'e1' }),
          // The ref decides, not what was clicked before.
          act({ kind: 'type', ref: 'e2', text: 'fakeaa' }),
          act({ kind: 'press', key: 'q' }),
          act(
            { kind: 'type', ref: 'e1', text: 'fakeee' },
            'ok (type)\ne1 cannot take the keyboard itself, so this went to the element that has focus.',
          ),
          act({ kind: 'click', ref: 'e5' }),
          act({ kind: 'type', text: 'fakebb' }, `ok\nFocused field ${held}`),
          act(
            { kind: 'fill', ref: 'e5', value: 'fakecc' },
            `ok (fill)\nField e5 ${held}`,
          ),
          act(
            { kind: 'type_at', x: 1, y: 2, text: 'fakedd' },
            `ok\nFocused field ${held}`,
          ),
          act({ kind: 'type', ref: 'e5', text: 'plain words' }),
          act({ kind: 'press', key: 'Enter' }),
        ],
      },
    ] as unknown as UIMessage[])
    expect(steps).not.toContain('fake')
    expect(steps).not.toContain('Press q')
    expect(steps).toContain('plain words')
    expect(steps).toContain('Press Enter')
  })

  test('helpers', () => {
    expect(normalizeToolName('mcp__roo_mcp__act')).toBe('act')
    expect(normalizeToolName('act')).toBe('act')
    expect(redactUrl('https://user:pw@example.com/?q=1&api_key=zzz')).toBe(
      'https://example.com/?q=1&api_key=[redacted]',
    )
  })

  test('reads the stored conversation', async () => {
    const conversations = {
      get: async (id: string) =>
        id === 'known'
          ? ({
              id,
              messages: ACP_RUN,
              targetType: 'claude',
              lastMessagedAt: 1,
              createdAt: 1,
              updatedAt: 1,
            } as const)
          : null,
    }
    expect(
      await buildPlaybookFromConversation('missing', undefined, {
        conversations,
      }),
    ).toEqual({ ok: false, reason: 'conversation_not_found' })
    const recorded = await buildPlaybookFromConversation('known', undefined, {
      conversations,
    })
    expect(recorded.ok && recorded.playbook.name).toBe(
      'Search GitHub for bun issues',
    )
  })

  test('records a chat with messages of an older version, without parts', () => {
    const old = [
      { id: 'old-u', role: 'user', content: 'hi' },
      { id: 'old-a', role: 'assistant', content: 'hello' },
    ] as never[]
    expect(recordPlaybookFromMessages([...old, ...NATIVE_RUN])).toEqual(
      recordPlaybookFromMessages(NATIVE_RUN),
    )
  })
})

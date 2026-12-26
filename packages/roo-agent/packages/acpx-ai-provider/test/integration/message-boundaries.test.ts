import { describe, expect, test } from 'bun:test'
import type { AcpRuntimeEvent, AcpRuntimeTurnResult } from 'acpx/runtime'
import { readUIMessageStream, streamText } from 'ai'
import { createAcpxProvider } from '../../src/index'
import { MockAcpRuntime } from '../helpers/mock-acp-runtime'

type Content = { type: 'text' | 'reasoning'; text: string }

const text = (
  value: string,
  messageId?: string,
  stream: 'output' | 'thought' = 'output',
): AcpRuntimeEvent => ({ type: 'text_delta', text: value, messageId, stream })

const cases: {
  name: string
  events: AcpRuntimeEvent[]
  expected: Content[]
}[] = [
  {
    name: 'same-message chunks preserve tokens and existing newlines',
    events: [text('Hel', 'a'), text('lo\n\nworld', 'a')],
    expected: [{ type: 'text', text: 'Hello\n\nworld' }],
  },
  {
    name: 'different messages become separate text parts',
    events: [text('First.', 'a'), text('Sec', 'b'), text('ond.', 'b')],
    expected: [
      { type: 'text', text: 'First.' },
      { type: 'text', text: 'Second.' },
    ],
  },
  {
    name: 'an identified reply starts after an unidentified notice',
    events: [text('Adapter notice.'), text('The answer.', 'a')],
    expected: [
      { type: 'text', text: 'Adapter notice.' },
      { type: 'text', text: 'The answer.' },
    ],
  },
  {
    name: 'agents without message IDs keep streaming into one part',
    events: [text('Hel'), text('lo')],
    expected: [{ type: 'text', text: 'Hello' }],
  },
  {
    name: 'missing IDs do not erase the current message identity',
    events: [
      text('First', 'a'),
      text(' continued'),
      text('.', 'a'),
      text('Second.', 'b'),
    ],
    expected: [
      { type: 'text', text: 'First continued.' },
      { type: 'text', text: 'Second.' },
    ],
  },
  {
    name: 'empty chunks can identify a new message before its text',
    events: [text('First.', 'a'), text('', 'b'), text('Second.')],
    expected: [
      { type: 'text', text: 'First.' },
      { type: 'text', text: 'Second.' },
    ],
  },
  {
    name: 'reasoning respects message boundaries too',
    events: [
      text('First plan.', 'a', 'thought'),
      text('New plan.', 'b', 'thought'),
    ],
    expected: [
      { type: 'reasoning', text: 'First plan.' },
      { type: 'reasoning', text: 'New plan.' },
    ],
  },
  {
    name: 'stream changes still separate content within one message',
    events: [
      text('Before', 'a'),
      text('Think', 'a', 'thought'),
      text('After', 'a'),
    ],
    expected: [
      { type: 'text', text: 'Before' },
      { type: 'reasoning', text: 'Think' },
      { type: 'text', text: 'After' },
    ],
  },
]

function providerFor(
  events: AcpRuntimeEvent[],
  agent = 'claude',
  result: AcpRuntimeTurnResult = {
    status: 'completed',
    stopReason: 'end_turn',
  },
) {
  return createAcpxProvider({
    agent,
    runtime: new MockAcpRuntime({ turnScripts: [{ events, result }] }),
  })
}

describe('ACP message boundaries', () => {
  // Exercise the AI SDK conversion as well as the provider: these UI parts
  // are what Roo persists and renders as separate Markdown blocks.
  test.each(cases)('UI stream: $name', async ({ events, expected }) => {
    const provider = providerFor(events)
    const result = streamText({ model: provider.languageModel(), prompt: 'hi' })
    let content: Content[] = []
    for await (const message of readUIMessageStream({
      stream: result.toUIMessageStream(),
    })) {
      content = message.parts.flatMap((part) =>
        part.type === 'text' || part.type === 'reasoning'
          ? [{ type: part.type, text: part.text }]
          : [],
      )
    }
    expect(content).toEqual(expected)
    await provider.close()
  })

  test.each(cases)('doGenerate: $name', async ({ events, expected }) => {
    const provider = providerFor(events)
    const result = await provider.languageModel().doGenerate({
      prompt: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    })
    expect(result.content).toEqual(expected)
    await provider.close()
  })
})

describe('a failure the Codex adapter also sends as text', () => {
  const LIMIT = "You've hit your usage limit. Try again at 3:00 PM."
  const tool = (
    status: string,
    tag: 'tool_call' | 'tool_call_update',
  ): AcpRuntimeEvent => ({
    type: 'tool_call',
    toolCallId: 't1',
    title: 'build',
    text: '',
    status,
    tag,
  })
  const usage: AcpRuntimeEvent = {
    type: 'status',
    text: '',
    tag: 'usage_update',
    used: 1,
    size: 2,
  }

  /** What the chat shows: the reply's text parts and the error. */
  async function turn(
    events: AcpRuntimeEvent[],
    failure?: string,
    agent = 'codex',
  ) {
    const provider = providerFor(
      events,
      agent,
      failure === undefined
        ? undefined
        : { status: 'failed', error: { message: failure } },
    )
    const { stream } = await provider.languageModel().doStream({
      prompt: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    })
    const texts = new Map<string, string>()
    const errors: string[] = []
    for await (const part of stream) {
      if (part.type === 'text-start') texts.set(part.id, '')
      if (part.type === 'text-delta')
        texts.set(part.id, (texts.get(part.id) ?? '') + part.delta)
      if (part.type === 'error') errors.push((part.error as Error).message)
    }
    await provider.close()
    return { texts: [...texts.values()], errors }
  }

  test('is only the error, not a reply', async () => {
    expect(await turn([text(`${LIMIT}\n\n`)], LIMIT)).toEqual({
      texts: [],
      errors: [LIMIT],
    })
  })

  test('gives the error its reason when the adapter names none', async () => {
    expect(await turn([text(`${LIMIT}\n\n`)], 'Internal error')).toEqual({
      texts: [],
      errors: [LIMIT],
    })
  })

  test('is not added to the answer Codex had begun', async () => {
    expect(
      await turn(
        [
          text('Warning: old config.\n\n'),
          text('Here is ', 'a'),
          text('half', 'a'),
          text(`${LIMIT}\n\n`),
        ],
        LIMIT,
      ),
    ).toEqual({
      texts: ['Warning: old config.\n\n', 'Here is half'],
      errors: [LIMIT],
    })
  })

  test('is recognised when usage or a closing step follows it', async () => {
    expect(
      await turn(
        [
          tool('in_progress', 'tool_call'),
          text(`${LIMIT}\n\n`),
          usage,
          tool('failed', 'tool_call_update'),
        ],
        LIMIT,
      ),
    ).toEqual({ texts: [], errors: [LIMIT] })
  })

  test('other adapter notices stay in the chat', async () => {
    const notice = 'Warning: old config.\n\n'
    expect(await turn([text(notice)])).toEqual({ texts: [notice], errors: [] })
    expect(await turn([text(notice)], 'Connection to Codex was lost.')).toEqual(
      { texts: [notice], errors: ['Connection to Codex was lost.'] },
    )
  })

  test("another agent's text is always its reply", async () => {
    expect(await turn([text('Half')], 'Internal error', 'claude')).toEqual({
      texts: ['Half'],
      errors: ['Internal error'],
    })
  })
})

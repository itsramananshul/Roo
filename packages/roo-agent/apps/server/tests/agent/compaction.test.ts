import { beforeEach, describe, expect, it } from 'bun:test'
import { AGENT_LIMITS } from '@roo/shared/constants/limits'
import { LLM_PROVIDERS } from '@roo/shared/schemas/llm'
import { type ModelMessage, pruneMessages, type ToolResultPart } from 'ai'
import {
  computeBudget,
  createCompactionPrepareStep,
  estimateTokens,
  estimateTotalTokens,
  getCurrentTokenCount,
  type StepWithUsage,
  trimToolResultsToFit,
} from '../../src/agent/compaction'
import {
  countBinaryParts,
  stripBinaryContent,
} from '../../src/agent/compaction/content'
import { CHARS_PER_TOKEN } from '../../src/agent/compaction/text-weight'
import {
  getMessageNormalizationOptions,
  normalizeMessagesForModel,
} from '../../src/agent/message-normalization'

const {
  COMPACTION_RESERVE_TOKENS,
  COMPACTION_FIXED_OVERHEAD,
  DEFAULT_CONTEXT_WINDOW,
} = AGENT_LIMITS

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function userMsg(text: string): ModelMessage {
  return { role: 'user', content: text }
}

function assistantMsg(text: string): ModelMessage {
  return { role: 'assistant', content: text }
}

function assistantToolCall(
  toolName: string,
  input: Record<string, unknown>,
): ModelMessage {
  return {
    role: 'assistant',
    content: [
      {
        type: 'tool-call',
        toolCallId: `call_${toolName}`,
        toolName,
        input,
      },
    ],
  }
}

function toolResult(
  toolName: string,
  text: string,
  toolCallId?: string,
): ModelMessage {
  return {
    role: 'tool',
    content: [
      {
        type: 'tool-result',
        toolCallId: toolCallId ?? `call_${toolName}`,
        toolName,
        output: { type: 'text' as const, value: text },
      },
    ],
  }
}

/** The text of a tool message's first result, whatever its output shape. */
function toolText(message: ModelMessage | undefined): string {
  if (message?.role !== 'tool') return ''
  const part = message.content[0]
  if (part?.type !== 'tool-result') return ''
  const output = part.output
  if (output.type === 'text' || output.type === 'error-text')
    return output.value
  if (output.type === 'content')
    return output.value
      .map((item) => (item.type === 'text' ? item.text : ''))
      .join('')
  return ''
}

function toolResultJson(toolName: string, value: unknown): ModelMessage {
  return {
    role: 'tool',
    content: [
      {
        type: 'tool-result',
        toolCallId: `call_${toolName}`,
        toolName,
        output: { type: 'json' as const, value },
      },
    ],
  }
}

function toolResultContent(
  toolName: string,
  value: Extract<ToolResultPart['output'], { type: 'content' }>['value'],
): ModelMessage {
  return {
    role: 'tool',
    content: [
      {
        type: 'tool-result',
        toolCallId: `call_${toolName}`,
        toolName,
        output: { type: 'content' as const, value },
      },
    ],
  }
}

function userMsgWithImage(text: string): ModelMessage {
  return {
    role: 'user',
    content: [
      { type: 'text', text },
      { type: 'image', image: new Uint8Array([1, 2, 3]) },
    ],
  }
}

function repeat(char: string, count: number): string {
  return char.repeat(count)
}

function agentConfig(
  overrides: Partial<{
    provider: string
    model: string
    upstreamProvider: string
    supportsImages: boolean
  }> = {},
) {
  return {
    conversationId: 'test-conversation',
    provider: LLM_PROVIDERS.OPENROUTER,
    model: 'moonshotai/kimi-k2.5',
    workingDir: '/tmp/roo-tests',
    ...overrides,
  }
}

function buildBrowserConversation(
  toolOutputSize: number,
  exchanges: number,
): ModelMessage[] {
  const messages: ModelMessage[] = [
    userMsg('Book me a flight from NYC to LAX on Kayak'),
  ]

  for (let i = 0; i < exchanges; i++) {
    messages.push(assistantToolCall(`action_${i}`, { step: i }))
    messages.push(toolResult(`action_${i}`, repeat('x', toolOutputSize)))
    messages.push(assistantMsg(`Completed step ${i}`))
  }

  return messages
}

/**
 * Asserts that no tool result survives without the assistant tool call that
 * produced it. This is the invariant that makes a compacted transcript a legal
 * request body: providers reject an orphaned tool result outright.
 */
function expectNoOrphanedToolResults(messages: ModelMessage[]): void {
  const seenCallIds = new Set<string>()

  for (const message of messages) {
    if (message.role === 'assistant' && Array.isArray(message.content)) {
      for (const part of message.content) {
        if (part.type === 'tool-call') {
          seenCallIds.add(part.toolCallId)
        }
      }
    }

    if (message.role === 'tool') {
      for (const part of message.content) {
        expect(seenCallIds.has(part.toolCallId)).toBe(true)
      }
    }
  }
}

const NO_STEPS: StepWithUsage[] = []

// ---------------------------------------------------------------------------
// computeBudget
// ---------------------------------------------------------------------------

describe('computeBudget: trigger threshold', () => {
  for (const size of [8_000, 16_000, 30_000, 40_000]) {
    it(`${size / 1000}K model → reserve is clamped to 50% of context`, () => {
      const { threshold } = computeBudget(size)
      expect(threshold).toBe(size - Math.floor(size * 0.5))
    })
  }

  for (const size of [64_000, 128_000, 200_000, 1_000_000]) {
    it(`${size / 1000}K model → reserve is fixed at COMPACTION_RESERVE_TOKENS`, () => {
      const { threshold } = computeBudget(size)
      expect(threshold).toBe(size - COMPACTION_RESERVE_TOKENS)
    })
  }
})

describe('computeBudget: overhead', () => {
  it('8K model → overhead is capped at 40% of context', () => {
    expect(computeBudget(8_000).overhead).toBe(3_200)
  })

  it('20K model → overhead is capped at 40% of context', () => {
    expect(computeBudget(20_000).overhead).toBe(8_000)
  })

  for (const size of [30_000, 64_000, 200_000]) {
    it(`${size / 1000}K model → overhead equals the constant`, () => {
      expect(computeBudget(size).overhead).toBe(COMPACTION_FIXED_OVERHEAD)
    })
  }

  // Without this, overhead alone exceeds the trigger and compaction never
  // stops firing on small models.
  for (const size of [4_000, 8_000, 16_000, 20_000, 30_000, 40_000, 200_000]) {
    it(`${size / 1000}K model → overhead stays under the threshold`, () => {
      const { threshold, overhead } = computeBudget(size)
      expect(overhead).toBeLessThan(threshold)
    })
  }
})

describe('computeBudget: measured overhead of a fitted request', () => {
  it('8K model → budgets from what is sent and holds back an eighth', () => {
    expect(computeBudget(8_192, 6_335)).toEqual({
      contextWindow: 8_192,
      threshold: 8_192 - 1_024,
      overhead: 6_335,
    })
  })

  it('16K model → holds back 2,048 for the reply', () => {
    expect(computeBudget(16_384, 6_335).threshold).toBe(16_384 - 2_048)
  })

  it('40K model → budgets from what is sent too', () => {
    expect(computeBudget(40_960, 7_800)).toEqual({
      contextWindow: 40_960,
      threshold: 40_960 - 5_120,
      overhead: 7_800,
    })
  })

  it('a full request is budgeted with its real size too', () => {
    expect(computeBudget(128_000, undefined, 31_000)).toEqual({
      contextWindow: 128_000,
      threshold: 128_000 - COMPACTION_RESERVE_TOKENS,
      overhead: 31_000,
    })
  })

  it('ignores a non-finite measurement', () => {
    expect(computeBudget(8_000, Number.NaN)).toEqual(computeBudget(8_000))
  })
})

describe('trimToolResultsToFit', () => {
  const opening = userMsg('answer the quiz')

  it('leaves a transcript that already fits untouched', () => {
    const messages = [
      opening,
      assistantToolCall('snapshot', {}),
      toolResult('snapshot', 'short'),
    ]
    expect(trimToolResultsToFit(messages, 10_000, 100)).toBe(messages)
  })

  it('shortens the largest result first, keeping its start, until it fits', () => {
    const messages = [
      opening,
      assistantToolCall('read', {}),
      toolResult('read', `HEAD${repeat('r', 3_000)}`),
      assistantToolCall('snapshot', {}),
      toolResult('snapshot', `TOP${repeat('s', 12_000)}`),
    ]
    const budget = 3_000
    const trimmed = trimToolResultsToFit(messages, budget, 500)

    expect(estimateTotalTokens(trimmed, 500)).toBeLessThanOrEqual(budget)
    expect(toolText(trimmed[2])).toBe(toolText(messages[2]))
    expect(toolText(trimmed[4]).startsWith('TOP')).toBe(true)
    expect(toolText(trimmed[4])).toContain('cut to fit')
    // The input is not mutated.
    expect(toolText(messages[4]).length).toBe(12_003)
  })

  it('trims text inside MCP content results', () => {
    const messages = [
      opening,
      assistantToolCall('snapshot', {}),
      toolResultContent('snapshot', [
        { type: 'text', text: repeat('m', 9_000) },
      ]),
    ]
    const trimmed = trimToolResultsToFit(messages, 1_500, 200)
    expect(estimateTotalTokens(trimmed, 200)).toBeLessThanOrEqual(1_500)
    expect(toolText(trimmed[2])).toContain('cut to fit')
  })

  it('cuts no more of a Chinese result than needed', () => {
    const messages: ModelMessage[] = [
      userMsg('总结网页'),
      assistantToolCall('read', {}),
      toolResult('read', repeat('页', 6_000)),
    ]
    const trimmed = trimToolResultsToFit(messages, 4_000, 0)
    expect(estimateTotalTokens(trimmed, 0)).toBeLessThanOrEqual(4_000)
    expect(estimateTotalTokens(trimmed, 0)).toBeGreaterThan(3_900)
  })

  it('cuts no more of a page snapshot than needed', () => {
    const messages: ModelMessage[] = [
      userMsg('compare the mice'),
      assistantToolCall('snapshot', {}),
      toolResult(
        'snapshot',
        repeat('- link "Mouse, USB-C" [ref=e12]\n', 1_000),
      ),
    ]
    const trimmed = trimToolResultsToFit(messages, 4_000, 0)
    expect(estimateTotalTokens(trimmed, 0)).toBeLessThanOrEqual(4_000)
    expect(estimateTotalTokens(trimmed, 0)).toBeGreaterThan(3_900)
  })

  it('never trims the opening message or below a readable minimum', () => {
    const messages = [
      userMsg(repeat('u', 6_000)),
      assistantToolCall('a', {}),
      toolResult('a', repeat('a', 1_000)),
    ]
    const trimmed = trimToolResultsToFit(messages, 100, 0)
    expect(trimmed[0]).toBe(messages[0])
    expect(toolText(trimmed[2]).length).toBeGreaterThanOrEqual(400)
  })
})

describe('computeBudget: invalid context windows', () => {
  // 0.5 is the interesting one: it is positive, so a `> 0` bound admits it,
  // and then flooring makes it a zero-token window.
  for (const invalid of [
    0,
    0.5,
    0.9,
    -1,
    Number.NaN,
    Number.POSITIVE_INFINITY,
  ]) {
    it(`${String(invalid)} falls back to the default context window`, () => {
      const budget = computeBudget(invalid)
      expect(budget.contextWindow).toBe(DEFAULT_CONTEXT_WINDOW)
      expect(budget.threshold).toBe(
        DEFAULT_CONTEXT_WINDOW - COMPACTION_RESERVE_TOKENS,
      )
    })
  }

  it('rounds a fractional context window down', () => {
    expect(computeBudget(200_000.9).contextWindow).toBe(200_000)
  })

  it('accepts the smallest usable window', () => {
    expect(computeBudget(1).contextWindow).toBe(1)
  })

  it('never produces a zero threshold', () => {
    for (const size of [0, 0.5, 1, 2, 100, 8_000, 200_000]) {
      expect(computeBudget(size).threshold).toBeGreaterThan(0)
    }
  })
})

// ---------------------------------------------------------------------------
// createCompactionPrepareStep
// ---------------------------------------------------------------------------

describe('createCompactionPrepareStep', () => {
  const contextWindow = 40_000
  const { threshold, overhead } = computeBudget(contextWindow)
  const prepareStep = createCompactionPrepareStep({ contextWindow })

  it('returns the messages untouched when under the threshold', async () => {
    const messages = buildBrowserConversation(200, 3)
    const result = await prepareStep({ messages, steps: NO_STEPS })
    expect(result.messages).toEqual(messages)
  })

  it('prunes older tool exchanges once over the threshold', async () => {
    const messages = buildBrowserConversation(4_000, 12)
    expect(estimateTotalTokens(messages, overhead)).toBeGreaterThan(threshold)

    const result = await prepareStep({ messages, steps: NO_STEPS })

    expect(estimateTotalTokens(result.messages, overhead)).toBeLessThanOrEqual(
      threshold,
    )
    expect(result.messages.length).toBeLessThan(messages.length)
  })

  it('keeps the original user request after pruning', async () => {
    const messages = buildBrowserConversation(4_000, 12)
    const result = await prepareStep({ messages, steps: NO_STEPS })

    expect(result.messages[0]).toEqual(messages[0])
  })

  it('never orphans a tool result', async () => {
    const messages = buildBrowserConversation(4_000, 12)
    const result = await prepareStep({ messages, steps: NO_STEPS })

    expectNoOrphanedToolResults(result.messages)
  })

  it('drops a recent tool exchange too large to keep, without orphaning its result', async () => {
    const messages = [
      userMsg('summarize this page'),
      assistantToolCall('snapshot', {}),
      toolResult('snapshot', repeat('x', 400_000)),
      assistantMsg('working on it'),
    ]

    const result = await prepareStep({ messages, steps: NO_STEPS })

    expect(estimateTotalTokens(result.messages, overhead)).toBeLessThanOrEqual(
      threshold,
    )
    expectNoOrphanedToolResults(result.messages)
    expect(result.messages.some((m) => m.role === 'tool')).toBe(false)
  })

  it('strips binary tool-result media the model already saw before pruning', async () => {
    const messages = [
      userMsg('screenshot the page'),
      assistantToolCall('screenshot', {}),
      toolResultContent('screenshot', [
        { type: 'text', text: repeat('x', 200_000) },
        {
          type: 'image-data',
          data: repeat('A', 200_000),
          mediaType: 'image/png',
        },
      ]),
      assistantMsg('I can see the page.'),
    ]

    expect(countBinaryParts(messages)).toBe(1)

    const result = await prepareStep({ messages, steps: NO_STEPS })

    expect(countBinaryParts(result.messages)).toBe(0)
  })

  it('keeps the picture of a tool result that has just arrived', async () => {
    const step = createCompactionPrepareStep({ contextWindow })
    const messages = [
      ...buildBrowserConversation(4_000, 12),
      assistantToolCall('screenshot', {}),
      toolResultContent('screenshot', [
        { type: 'text', text: 'Captured screenshot' },
        {
          type: 'image-data',
          data: repeat('A', 120_000),
          mediaType: 'image/png',
        },
      ]),
    ]

    const result = await step({ messages, steps: NO_STEPS })

    expect(countBinaryParts(result.messages)).toBe(1)
    expect(result.messages.at(-1)).toEqual(messages.at(-1) as ModelMessage)
  })

  it('keeps a just-arrived tool picture that was split into a user message', async () => {
    const step = createCompactionPrepareStep({ contextWindow })
    const raw = [
      ...buildBrowserConversation(4_000, 12),
      assistantToolCall('screenshot', {}),
      toolResultContent('screenshot', [
        { type: 'text', text: 'Captured screenshot' },
        {
          type: 'image-data',
          data: repeat('A', 120_000),
          mediaType: 'image/png',
        },
      ]),
    ]
    const messages = normalizeMessagesForModel(raw, {
      supportsImages: true,
      supportsMediaInToolResults: false,
    })

    const result = await step({ messages, steps: NO_STEPS })
    const last = result.messages.at(-1)
    expect(last?.role).toBe('user')
    expect(Array.isArray(last?.content)).toBe(true)
    if (last?.role === 'user' && Array.isArray(last.content)) {
      expect(last.content.some((part) => part.type === 'image')).toBe(true)
    }
  })

  it('keeps a picture attached to the current message', async () => {
    const picture = {
      type: 'file' as const,
      mediaType: 'image/png',
      data: 'abcd',
    }
    const asked: ModelMessage = {
      role: 'user',
      content: [{ type: 'text', text: 'What is in this picture?' }, picture],
    }
    const earlier: ModelMessage = {
      role: 'user',
      content: [{ type: 'text', text: 'And in this older one?' }, picture],
    }
    for (const size of [4_000, 9_000]) {
      const chat = createCompactionPrepareStep({ contextWindow })
      const messages = [
        ...buildBrowserConversation(size, 12),
        earlier,
        assistantMsg('A cat.'),
        asked,
      ]
      const first = (await chat({ messages, steps: NO_STEPS })).messages
      expect(first.length).toBeLessThan(messages.length)
      expect(first.at(-1)).toEqual(asked)
      expect(first).not.toContainEqual(earlier)

      // Still there when a later step of the same turn is shortened.
      const later = await chat({
        messages: [...first, ...buildBrowserConversation(size, 12).slice(1)],
        steps: [{ usage: { inputTokens: 1_000 } }],
      })
      expect(later.messages).toContainEqual(asked)
      expect(estimateTotalTokens(later.messages, overhead)).toBeLessThanOrEqual(
        threshold,
      )
    }
  })

  it('leaves attachments out when the request cannot fit with them', async () => {
    const messages: ModelMessage[] = [
      {
        role: 'user',
        content: [
          { type: 'text', text: 'Compare these' },
          ...Array.from({ length: 60 }, () => ({
            type: 'file' as const,
            mediaType: 'image/png',
            data: 'abcd',
          })),
        ],
      },
    ]
    const result = await createCompactionPrepareStep({ contextWindow })({
      messages,
      steps: NO_STEPS,
    })
    expect(estimateTotalTokens(result.messages, overhead)).toBeLessThanOrEqual(
      threshold,
    )
  })

  it('prefers reported usage over estimation when deciding to compact', async () => {
    const messages = buildBrowserConversation(200, 3)
    const steps: StepWithUsage[] = [
      { usage: { inputTokens: threshold + 1_000, outputTokens: 0 } },
    ]

    const result = await prepareStep({ messages, steps })

    // The transcript is tiny, so only the reported usage can have tripped it.
    expect(result.messages.length).toBeLessThan(messages.length)
  })

  it('is idempotent once the transcript is already at the floor', async () => {
    const messages = buildBrowserConversation(4_000, 12)
    const once = await prepareStep({ messages, steps: NO_STEPS })
    const twice = await prepareStep({
      messages: once.messages,
      steps: NO_STEPS,
    })

    expect(twice.messages).toEqual(once.messages)
  })

  it('uses the default context window when none is supplied', async () => {
    const defaultStep = createCompactionPrepareStep()
    const messages = buildBrowserConversation(4_000, 12)

    // 12 exchanges is far under a 200K window, so nothing should change.
    const result = await defaultStep({ messages, steps: NO_STEPS })
    expect(result.messages).toEqual(messages)
  })
})

// ---------------------------------------------------------------------------
// Context retention: compaction must keep as much of the run as fits
// ---------------------------------------------------------------------------

/**
 * The shape from the review probe: 1 opening request plus 40 exchanges of
 * call, result and a short note, so 121 messages and about 261K estimated
 * tokens against a 200K window.
 */
function buildLongRun(): ModelMessage[] {
  const messages: ModelMessage[] = [userMsg('Research flights and hotels')]
  for (let i = 0; i < 40; i++) {
    messages.push({
      role: 'assistant',
      content: [
        {
          type: 'tool-call',
          toolCallId: `call_${i}`,
          toolName: 'snapshot',
          input: { step: i },
        },
      ],
    })
    messages.push(toolResult('snapshot', repeat('x', 18_900), `call_${i}`))
    messages.push(assistantMsg(`Noted page ${i}`))
  }
  return messages
}

function pruneOnly(messages: ModelMessage[]): ModelMessage[] {
  return pruneMessages({
    messages: stripBinaryContent(messages),
    reasoning: 'all',
    toolCalls: `before-last-${AGENT_LIMITS.COMPACTION_PRUNE_KEEP_RECENT_MESSAGES}-messages`,
    emptyMessages: 'remove',
  })
}

describe('createCompactionPrepareStep: context retention', () => {
  const contextWindow = 200_000
  const { threshold, overhead } = computeBudget(contextWindow)
  // Every test is a chat of its own.
  let prepareStep = createCompactionPrepareStep({ contextWindow })
  beforeEach(() => {
    prepareStep = createCompactionPrepareStep({ contextWindow })
  })

  it('starts a turn from how the provider counted the turn before', async () => {
    const tools = { contextWindow: 128_000, fullRequestTokens: 30_000 }
    const chat = createCompactionPrepareStep(tools)
    const messages = buildBrowserConversation(12_000, 17)
    const estimate = estimateTotalTokens(messages, 30_000)
    expect(estimate).toBeLessThan(108_000)
    expect((await chat({ messages, steps: NO_STEPS })).messages).toBe(messages)

    // This provider counts a third more than the estimate.
    const steps = [{ usage: { inputTokens: Math.ceil(estimate * 1.33) } }]
    await chat({ messages, steps })
    // However long the whole chat is, the latest part that fits is kept.
    for (const earlier of [0, 200]) {
      const next = [
        ...buildBrowserConversation(12_000, earlier),
        ...messages,
        userMsg('Which was cheapest?'),
      ]
      const { messages: sent } = await chat({ messages: next, steps: NO_STEPS })
      const tokens = estimateTotalTokens(sent, 30_000) * 1.33
      expect(tokens).toBeLessThanOrEqual(108_000)
      // Less than fits: dropping old turns leaves headroom.
      expect(tokens).toBeGreaterThan(80_000)
      expect(sent.at(-1)).toEqual(next.at(-1) as ModelMessage)
    }
  })

  it('returns the pruned transcript when pruning alone fits, with no usage reported', async () => {
    const messages = buildLongRun()
    expect(messages).toHaveLength(121)
    const before = estimateTotalTokens(messages, overhead)
    expect(before).toBeGreaterThan(250_000)

    const result = await prepareStep({ messages, steps: NO_STEPS })

    // Pruning alone lands near 100K. Before the fix the savings were read as
    // "excess" and the run collapsed to 3 messages.
    expect(result.messages).toEqual(pruneOnly(messages))
    expect(result.messages.length).toBeGreaterThan(60)
    expect(result.messages.slice(-40)).toEqual(messages.slice(-40))
    expect(estimateTotalTokens(result.messages, overhead)).toBeGreaterThan(
      80_000,
    )
    expect(estimateTotalTokens(result.messages, overhead)).toBeLessThanOrEqual(
      threshold,
    )
  })

  it('returns the pruned transcript when reported usage roughly matches the estimate', async () => {
    const messages = buildLongRun()
    const estimate = estimateTotalTokens(messages, overhead)
    // The provider counted 5K more than the estimate for this same prompt.
    const steps: StepWithUsage[] = [
      { usage: { inputTokens: estimate + 5_000, outputTokens: 0 } },
    ]

    const result = await prepareStep({ messages, steps })

    expect(result.messages).toEqual(pruneOnly(messages))
  })

  it('cuts well below the threshold when pruning is not enough', async () => {
    // Text-only turns cannot be pruned, so the fallback has to drop some.
    const messages: ModelMessage[] = [userMsg('Write the report')]
    for (let i = 0; i < 60; i++) {
      messages.push(userMsg(`q${i} ${repeat('q', 9_000)}`))
      messages.push(assistantMsg(`a${i} ${repeat('a', 9_000)}`))
    }

    const result = await prepareStep({ messages, steps: NO_STEPS })
    const kept = result.messages
    const tailLength = kept.length - 1

    expect(kept[0]).toEqual(messages[0])
    expect(kept.slice(1)).toEqual(messages.slice(-tailLength))
    // Leaves headroom so the next page read does not cut the history again.
    const target = overhead + (threshold - overhead) * 0.7
    expect(estimateTotalTokens(kept, overhead)).toBeLessThanOrEqual(target)
    // It did not drop more than needed to reach that headroom: one more pair
    // would still sit above the target.
    const oneMore = [messages[0], ...messages.slice(-(tailLength + 1))]
    const oneMoreCost = oneMore.reduce(
      (sum, message) => sum + estimateTokens([message]),
      overhead,
    )
    expect(oneMoreCost).toBeGreaterThan(target)
    expect(kept.length).toBeGreaterThan(30)
  })

  it('lowers the budget by the real excess of reported usage and leaves headroom', async () => {
    const messages = buildLongRun()
    const estimate = estimateTotalTokens(messages, overhead)
    const prunedTokens = estimateTotalTokens(pruneOnly(messages), overhead)
    // The provider counts 100K more than the estimate (for example, tool
    // schemas far larger than the overhead allowance). Pruning alone then no
    // longer fits, so some oldest turns must go, but not all of them.
    const excess = threshold - prunedTokens + 10_000
    const steps: StepWithUsage[] = [
      { usage: { inputTokens: estimate + excess, outputTokens: 0 } },
    ]

    const result = await prepareStep({ messages, steps })
    const resultTokens = estimateTotalTokens(result.messages, overhead)

    expect(resultTokens + excess).toBeLessThanOrEqual(threshold)
    expect(resultTokens).toBeLessThanOrEqual(
      overhead + (threshold - excess - overhead) * 0.7,
    )
    expect(resultTokens + excess).toBeGreaterThan(threshold * 0.6)
    expect(result.messages[0]).toEqual(messages[0])
    expect(result.messages.at(-1)).toEqual(messages.at(-1))
    expectNoOrphanedToolResults(result.messages)
  })

  it('still compacts an uncompacted transcript when usage came from a smaller earlier prompt', async () => {
    // If a step's usage described a compacted prompt but the messages handed
    // in were the full history, trusting usage alone would send the full
    // history to the provider. The estimate catches it.
    const messages = buildLongRun()
    const steps: StepWithUsage[] = [
      { usage: { inputTokens: 90_000, outputTokens: 500 } },
    ]

    const result = await prepareStep({ messages, steps })

    expect(result.messages).toEqual(pruneOnly(messages))
  })

  it('does not cut the history again on the next steps', async () => {
    let messages: ModelMessage[] = [userMsg('Write the report')]
    let cuts = 0
    for (let i = 0; i < 80; i++) {
      messages = [...messages, assistantMsg(`${i}: ${repeat('y', 18_900)}`)]
      const sent = (await prepareStep({ messages, steps: NO_STEPS })).messages
      if (sent.length < messages.length) cuts++
      messages = sent
    }
    expect(cuts).toBeGreaterThan(0)
    expect(cuts).toBeLessThan(10)
  })

  it('keeps the page just read whole on a small model when it fits', async () => {
    // Prompt and tools of a fitted request take most of the window, so a share
    // of the whole threshold would leave the messages nothing.
    const fitted = { contextWindow: 8_192, overheadTokens: 5_400 }
    const messages = [
      userMsg('Find the price'),
      ...Array.from({ length: 6 }, (_, i) =>
        assistantMsg(`${i}: ${repeat('n', 1_500)}`),
      ),
      assistantToolCall('snapshot', {}),
      toolResult('snapshot', repeat('p', 4_500)),
    ]
    const { messages: kept } = await createCompactionPrepareStep(fitted)({
      messages,
      steps: NO_STEPS,
    })
    expect(kept.length).toBeLessThan(messages.length)
    expect(kept[0]).toEqual(messages[0])
    expect(kept.slice(-2)).toEqual(messages.slice(-2))
  })

  it('keeps the latest result and an attached picture that fit without headroom', async () => {
    const window = 40_000
    const room = computeBudget(window)
    const free = (room.threshold - room.overhead) * CHARS_PER_TOKEN
    const picture: ModelMessage = {
      role: 'user',
      content: [
        { type: 'text', text: 'What is on it?' },
        { type: 'image', image: 'aGk=', mediaType: 'image/png' },
      ],
    }
    const result = toolResult('snapshot', repeat('p', Math.floor(free * 0.6)))
    const messages = [
      userMsg('Hello'),
      assistantMsg(repeat('o', free)),
      picture,
      assistantToolCall('snapshot', {}),
      result,
    ]
    const { messages: kept } = await createCompactionPrepareStep({
      contextWindow: window,
    })({ messages, steps: NO_STEPS })
    expect(kept).toContainEqual(picture)
    expect(kept.at(-1)).toEqual(result)
    expectNoOrphanedToolResults(kept)
  })

  it('keeps the call with an oversized last tool result that follows the opening message', async () => {
    const small = createCompactionPrepareStep({ contextWindow: 8_000 })
    const messages = [
      userMsg('click it'),
      assistantToolCall('click', {}),
      toolResult('click', repeat('x', 9_000)),
    ]

    const result = await small({ messages, steps: NO_STEPS })

    // Before the fix this returned [user, tool]: an orphaned result that
    // providers reject outright.
    expectNoOrphanedToolResults(result.messages)
    expect(result.messages.slice(0, 2)).toEqual(messages.slice(0, 2))
    // The result alone is over the window, so it is kept but shortened rather
    // than sent whole and refused by the provider.
    const text = toolText(result.messages[2])
    expect(text.length).toBeLessThan(9_000)
    expect(text).toContain("cut to fit this model's context window")
    expect(text.startsWith('xxxx')).toBe(true)
  })

  /** Runs a turn whose steps each read a 30,000 character page. */
  async function runLongTurn(
    history: ModelMessage[],
    options: { turnMessages?: number; steerAt?: number } = {},
  ): Promise<ModelMessage[]> {
    const step = createCompactionPrepareStep({
      contextWindow,
      turnMessages: () => options.turnMessages ?? 1,
    })
    let messages = history
    for (let i = 0; i < 40; i++) {
      const steps: StepWithUsage[] = i === 0 ? [] : [{}]
      if (i === options.steerAt)
        messages = [...messages, userMsg('Never open the billing page')]
      messages = (await step({ messages, steps })).messages
      messages = [
        ...messages,
        {
          role: 'assistant',
          content: [
            {
              type: 'tool-call',
              toolCallId: `call_${i}`,
              toolName: 'navigate',
              input: {},
            },
          ],
        },
        toolResult('navigate', repeat('x', 30_000), `call_${i}`),
      ]
    }
    return messages
  }

  it('keeps the current task and later instructions, not only the first message', async () => {
    const messages = await runLongTurn(
      [
        userMsg('What is the capital of France?'),
        assistantMsg('Paris.'),
        userMsg('CURRENT TASK'),
      ],
      { steerAt: 5 },
    )

    expect(messages.slice(0, 5).map(({ role }) => role)).toEqual([
      'user',
      'assistant',
      'user',
      'user',
      'assistant',
    ])
    expect(messages[2]).toEqual(userMsg('CURRENT TASK'))
    expect(messages[3]).toEqual(userMsg('Never open the billing page'))
  })

  it('compacts the history of a long run on Chinese pages before the next message', async () => {
    const messages: ModelMessage[] = [userMsg('读这些网页')]
    for (let i = 0; i < 14; i++) {
      messages.push({
        role: 'assistant',
        content: [
          {
            type: 'tool-call',
            toolCallId: `call_${i}`,
            toolName: 'read',
            input: {},
          },
        ],
      })
      messages.push(toolResult('read', repeat('页', 20_000), `call_${i}`))
    }
    messages.push(assistantMsg('完成'), userMsg('你好?'))

    const result = await prepareStep({ messages, steps: NO_STEPS })

    // At 0.7 tokens per character the pages alone took 196,000.
    const characters = JSON.stringify(result.messages).length
    expect(characters * 0.7).toBeLessThan(140_000)
    expect(result.messages.at(-1)).toEqual(userMsg('你好?'))
  })

  it('keeps the task a turn goes on from', async () => {
    const messages = await runLongTurn(
      [
        userMsg('What is the capital of France?'),
        assistantMsg('Paris.'),
        userMsg('CURRENT TASK'),
        assistantMsg('Read the first page.'),
        userMsg('Your reply was cut off. Go on.'),
      ],
      { turnMessages: 2 },
    )

    expect(messages).toContainEqual(userMsg('CURRENT TASK'))
    expect(messages).toContainEqual(userMsg('Your reply was cut off. Go on.'))
  })

  it('leaves a compacted transcript alone on the next step', async () => {
    const messages = buildLongRun()
    const once = await prepareStep({ messages, steps: NO_STEPS })
    const reported = estimateTotalTokens(once.messages, overhead)
    const next = [...once.messages, assistantMsg('Next step')]

    const twice = await prepareStep({
      messages: next,
      steps: [{ usage: { inputTokens: reported, outputTokens: 10 } }],
    })

    expect(twice.messages).toEqual(next)
  })
})

describe('estimateTokens', () => {
  it('estimates text messages as chars/3', () => {
    const msgs = [userMsg('a'.repeat(300))]
    expect(estimateTokens(msgs)).toBe(100)
  })

  it('counts other scripts as denser than Latin text', () => {
    expect(estimateTokens([userMsg(repeat('页', 300))])).toBe(300)
    expect(estimateTokens([userMsg(repeat('म', 300))])).toBe(300)
    expect(estimateTokens([userMsg(repeat('я', 300))])).toBe(150)
    expect(estimateTokens([userMsg(repeat('é', 300))])).toBe(100)
  })

  it('estimates tool result text', () => {
    const msgs = [toolResult('test', 'a'.repeat(600))]
    expect(estimateTokens(msgs)).toBe(200)
  })

  it('estimates tool result JSON', () => {
    const obj = { key: 'a'.repeat(100) }
    const msgs = [toolResultJson('test', obj)]
    const serialized = JSON.stringify(obj)
    expect(estimateTokens(msgs)).toBe(Math.ceil(serialized.length / 3))
  })

  it('estimates tool result content without counting base64 payload size', () => {
    const msgs = [
      toolResultContent('snapshot', [
        { type: 'text', text: 'Screenshot taken' },
        {
          type: 'image-data',
          data: 'x'.repeat(120_000),
          mediaType: 'image/png',
        },
      ]),
    ]

    const textTokens = Math.ceil('Screenshot taken'.length / 3)
    expect(estimateTokens(msgs)).toBe(textTokens + 1000)
  })

  it('counts images as 1000 tokens each', () => {
    const msgs = [userMsgWithImage('hello')]
    const textTokens = Math.ceil('hello'.length / 3)
    expect(estimateTokens(msgs)).toBe(textTokens + 1000)
  })

  it('counts multiple images', () => {
    const msg: ModelMessage = {
      role: 'user',
      content: [
        { type: 'text', text: 'compare these' },
        { type: 'image', image: new Uint8Array([1]) },
        { type: 'image', image: new Uint8Array([2]) },
      ],
    }
    const textTokens = Math.ceil('compare these'.length / 3)
    expect(estimateTokens([msg])).toBe(textTokens + 2000)
  })

  it('handles tool call input', () => {
    const msgs = [assistantToolCall('navigate', { url: 'https://example.com' })]
    // A link is mostly punctuation: 29 characters, but more than 10 tokens.
    expect(estimateTokens(msgs)).toBe(13)
  })

  // Counted with the o200k tokenizer of current OpenAI models.
  it.each([
    ['page snapshot', '- link "Mouse M185, USB-C" [ref=e12]\n', 15],
    ['table', '| 2026-12-26 | $13.37 | 7 | OK |\n', 19],
    ['Japanese', 'ワイヤレスマウス 送料無料 翌日配達', 12],
    ['Chinese', '这个城市的历史可以追溯到两千多年前。', 14],
  ])('never counts a %s far too low', (_kind, line, tokens) => {
    const estimate = estimateTokens([userMsg(line.repeat(100))])
    expect(estimate).toBeGreaterThan(tokens * 100 * 0.9)
    expect(estimate).toBeLessThan(tokens * 100 * 1.5)
  })

  it('handles empty messages', () => {
    expect(estimateTokens([])).toBe(0)
  })
})

describe('OpenAI computer screenshots', () => {
  const screenshot = (step: number) =>
    toolResultJson(`computer_${step}`, {
      output: {
        type: 'computer_screenshot',
        imageUrl: `data:image/png;base64,${repeat('A', 200_000)}`,
      },
    })

  it('count as pictures, not as text', () => {
    expect(estimateTokens([screenshot(1)])).toBe(1_000)
  })

  it('do not push the request and earlier steps out of a wide window', async () => {
    const messages = [userMsg('fill in the form')]
    for (let step = 0; step < 12; step++) {
      messages.push(assistantToolCall(`computer_${step}`, {}))
      messages.push(screenshot(step))
    }
    const prepareStep = createCompactionPrepareStep({ contextWindow: 400_000 })
    const result = await prepareStep({ messages, steps: NO_STEPS })
    expect(result.messages).toEqual(messages)
  })
})

describe('stripBinaryContent', () => {
  it('replaces content outputs with placeholder text and counts media parts', () => {
    const msgs = [
      toolResultContent('snapshot', [
        { type: 'text', text: 'Before image' },
        {
          type: 'image-data',
          data: 'abcd',
          mediaType: 'image/png',
        },
        {
          type: 'file-data',
          data: 'efgh',
          mediaType: 'application/pdf',
          filename: 'report.pdf',
        },
      ]),
    ]

    const stripped = stripBinaryContent(msgs)
    const output = (
      stripped[0].content as Array<{ output: { type: string; value: string } }>
    )[0].output

    expect(countBinaryParts(msgs)).toBe(2)
    expect(output.type).toBe('text')
    expect(output.value).toContain('Before image')
    expect(output.value).toContain('[Image]')
    expect(output.value).toContain('[File: report.pdf]')
    expect(output.value).not.toContain('abcd')
    expect(output.value).not.toContain('efgh')
  })
})

describe('getMessageNormalizationOptions', () => {
  it('marks openrouter-compatible transports as requiring normalization', () => {
    expect(
      getMessageNormalizationOptions(
        agentConfig({ provider: LLM_PROVIDERS.OPENROUTER }),
      ).supportsMediaInToolResults,
    ).toBe(false)

    expect(
      getMessageNormalizationOptions(
        agentConfig({
          provider: LLM_PROVIDERS.ROO,
          upstreamProvider: LLM_PROVIDERS.OPENAI,
        }),
      ).supportsMediaInToolResults,
    ).toBe(false)
  })

  it('keeps native anthropic and openai transports unchanged', () => {
    expect(
      getMessageNormalizationOptions(
        agentConfig({ provider: LLM_PROVIDERS.ANTHROPIC }),
      ).supportsMediaInToolResults,
    ).toBe(true)
    expect(
      getMessageNormalizationOptions(
        agentConfig({ provider: LLM_PROVIDERS.OPENAI }),
      ).supportsMediaInToolResults,
    ).toBe(true)
  })
})

describe('normalizeMessagesForModel', () => {
  it('moves screenshot media into a follow-up user message for incompatible providers', () => {
    const messages = [
      assistantToolCall('snapshot', { page: 2 }),
      toolResultContent('snapshot', [
        { type: 'text', text: 'Captured screenshot' },
        {
          type: 'image-data',
          data: 'abcd',
          mediaType: 'image/png',
        },
      ]),
    ]

    const normalized = normalizeMessagesForModel(messages, {
      supportsImages: true,
      supportsMediaInToolResults: false,
    })

    expect(normalized).toHaveLength(3)

    const toolMessage = normalized[1]
    expect(toolMessage.role).toBe('tool')
    const output = (toolMessage.content as ToolResultPart[])[0].output
    expect(output.type).toBe('text')
    if (output.type === 'text') {
      expect(output.value).toContain('Captured screenshot')
      expect(output.value).toContain('[Image]')
      expect(output.value).not.toContain('abcd')
    }

    const mediaMessage = normalized[2]
    expect(mediaMessage.role).toBe('user')
    expect(Array.isArray(mediaMessage.content)).toBe(true)
    if (Array.isArray(mediaMessage.content)) {
      expect(mediaMessage.content[0]).toEqual({
        type: 'text',
        text: 'Attached image(s) from tool result:',
      })
      expect(mediaMessage.content[1]).toEqual({
        type: 'image',
        image: 'abcd',
        mediaType: 'image/png',
      })
    }
  })

  it('keeps media out of the prompt when the model does not support image input', () => {
    const messages = [
      assistantToolCall('snapshot', { page: 2 }),
      toolResultContent('snapshot', [
        { type: 'text', text: 'Captured screenshot' },
        {
          type: 'image-data',
          data: 'abcd',
          mediaType: 'image/png',
        },
      ]),
    ]

    const normalized = normalizeMessagesForModel(messages, {
      supportsImages: false,
      supportsMediaInToolResults: false,
    })

    expect(normalized).toHaveLength(2)
    const output = (normalized[1].content as ToolResultPart[])[0].output
    expect(output.type).toBe('text')
  })

  it('converts generic file attachments into follow-up user file parts', () => {
    const messages = [
      assistantToolCall('fetch_report', { id: 'report-1' }),
      toolResultContent('fetch_report', [
        { type: 'text', text: 'Downloaded report' },
        {
          type: 'file-data',
          data: 'cGRm',
          mediaType: 'application/pdf',
          filename: 'report.pdf',
        },
      ]),
    ]

    const normalized = normalizeMessagesForModel(messages, {
      supportsImages: true,
      supportsMediaInToolResults: false,
    })

    expect(normalized).toHaveLength(3)
    expect(normalized[2].role).toBe('user')
    if (Array.isArray(normalized[2].content)) {
      expect(normalized[2].content[0]).toEqual({
        type: 'text',
        text: 'Attached file(s) from tool result:',
      })
      expect(normalized[2].content[1]).toEqual({
        type: 'file',
        data: 'cGRm',
        mediaType: 'application/pdf',
        filename: 'report.pdf',
      })
    }
  })
})

// ---------------------------------------------------------------------------
// getCurrentTokenCount
// ---------------------------------------------------------------------------

describe('getCurrentTokenCount: additive trailing accounting', () => {
  const { overhead } = computeBudget(200_000)

  it('returns the estimate plus overhead when no steps exist', () => {
    const msgs = [userMsg('a'.repeat(400))]
    const result = getCurrentTokenCount([], msgs, overhead)
    expect(result).toBe(estimateTokens(msgs) + overhead)
  })

  it('returns the estimate when the last step has no usage', () => {
    const steps: StepWithUsage[] = [{ usage: undefined }]
    const msgs = [userMsg('hello')]
    const result = getCurrentTokenCount(steps, msgs, overhead)
    expect(result).toBe(estimateTokens(msgs) + overhead)
  })

  it('adds outputTokens to base when no trailing post-step messages remain', () => {
    const steps: StepWithUsage[] = [
      { usage: { inputTokens: 50_000, outputTokens: 2_000 } },
    ]
    const msgs = [userMsg('hello'), assistantMsg('response')]
    const result = getCurrentTokenCount(steps, msgs, overhead)
    expect(result).toBe(52_000)
  })

  it('adds trailing tool result tokens to base + output', () => {
    const toolOutput = 'x'.repeat(40_000) // ~10K tokens
    const steps: StepWithUsage[] = [
      { usage: { inputTokens: 100_000, outputTokens: 1_000 } },
    ]
    const msgs = [
      userMsg('hello'),
      assistantToolCall('snapshot', {}),
      toolResult('snapshot', toolOutput),
    ]

    const result = getCurrentTokenCount(steps, msgs, overhead)
    const expectedTrailing = estimateTokens([
      toolResult('snapshot', toolOutput),
    ])
    expect(result).toBe(100_000 + 1_000 + expectedTrailing)
  })

  it('catches large DOM snapshot that would bypass threshold', () => {
    // Simulates the original bug: last step saw 150K tokens,
    // then a 100K-char tool result (~25K tokens) is added
    const largeSnapshot = 'x'.repeat(100_000)
    const steps: StepWithUsage[] = [
      { usage: { inputTokens: 150_000, outputTokens: 500 } },
    ]
    const msgs = [
      userMsg('navigate to site'),
      assistantToolCall('snapshot', {}),
      toolResult('snapshot', largeSnapshot),
    ]

    const result = getCurrentTokenCount(steps, msgs, overhead)
    // Must be significantly above 150K. The old code returned a stale 150K.
    expect(result).toBeGreaterThan(170_000)
  })

  it('counts multiple trailing tool results', () => {
    const steps: StepWithUsage[] = [
      { usage: { inputTokens: 80_000, outputTokens: 1_000 } },
    ]
    const msgs = [
      userMsg('do things'),
      assistantToolCall('click', { selector: '#btn' }),
      toolResult('click', 'x'.repeat(4_000)),
      toolResult('snapshot', 'y'.repeat(8_000)),
    ]

    const result = getCurrentTokenCount(steps, msgs, overhead)
    const trailing1 = estimateTokens([toolResult('click', 'x'.repeat(4_000))])
    const trailing2 = estimateTokens([
      toolResult('snapshot', 'y'.repeat(8_000)),
    ])
    expect(result).toBe(80_000 + 1_000 + trailing1 + trailing2)
  })

  it('counts the synthetic follow-up user media message too', () => {
    const steps: StepWithUsage[] = [
      { usage: { inputTokens: 50_000, outputTokens: 500 } },
    ]
    const msgs = normalizeMessagesForModel(
      [
        userMsg('hello'),
        assistantToolCall('snapshot', {}),
        toolResultContent('snapshot', [
          { type: 'text', text: 'Captured screenshot' },
          {
            type: 'image-data',
            data: 'abcd',
            mediaType: 'image/png',
          },
        ]),
      ],
      {
        supportsImages: true,
        supportsMediaInToolResults: false,
      },
    )

    const result = getCurrentTokenCount(steps, msgs, overhead)
    const trailing = estimateTokens(msgs.slice(-2))

    expect(result).toBe(50_000 + 500 + trailing)
  })

  it('stops counting trailing at the most recent assistant message', () => {
    const steps: StepWithUsage[] = [
      { usage: { inputTokens: 50_000, outputTokens: 500 } },
    ]
    const msgs = [
      userMsg('hello'),
      assistantToolCall('click', {}),
      toolResult('click', 'x'.repeat(4_000)),
      assistantMsg('done'),
    ]

    const result = getCurrentTokenCount(steps, msgs, overhead)
    expect(result).toBe(50_500)
  })

  it('handles zero outputTokens gracefully', () => {
    const steps: StepWithUsage[] = [{ usage: { inputTokens: 50_000 } }]
    const msgs = [userMsg('hello')]
    const result = getCurrentTokenCount(steps, msgs, overhead)
    expect(result).toBe(50_000)
  })
})

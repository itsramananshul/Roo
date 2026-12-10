/**
 * A model with a small context window (a local Ollama model at 8K) must get a
 * request that fits: the full ~40K-token catalogue made Ollama silently drop
 * the start of the prompt, so the model never saw its instructions or tools.
 */
import { describe, expect, it } from 'bun:test'
import { asSchema, jsonSchema, type ToolSet, tool } from 'ai'
import { z } from 'zod'
import { buildSystemPrompt } from '../../src/agent/prompt'
import {
  clipToolOutput,
  fitToolsToContextWindow,
  SMALL_CONTEXT_PROMPT_EXCLUDES,
  shortenText,
} from '../../src/agent/small-context'

const longText = (sentence: string, times: number) =>
  Array.from({ length: times }, () => sentence).join(' ')

function fakeTool(name: string, size = 400) {
  return tool({
    description: longText(`The ${name} tool does one thing well.`, size / 36),
    inputSchema: jsonSchema<{ url: string }>({
      type: 'object',
      properties: {
        url: {
          type: 'string',
          description: longText('Where the page is.', 20),
        },
      },
      required: ['url'],
    }),
    execute: async () => ({
      content: [{ type: 'text', text: 'x'.repeat(50_000) }],
    }),
  })
}

function catalogue(): ToolSet {
  const names = [
    'video',
    'plot',
    'navigate',
    'snapshot',
    'act',
    'read',
    'tabs',
    'find',
    'recall',
    'wait',
    'history',
    'ask_user',
    'ask_user_wait',
    'evaluate',
    'goal_complete',
    'goal_blocked',
  ]
  return Object.fromEntries(names.map((name) => [name, fakeTool(name)]))
}

describe('fitting the request to a small context window', () => {
  it('leaves a large window untouched', async () => {
    const tools = catalogue()
    const fitted = await fitToolsToContextWindow(tools, 200_000)
    expect(fitted.tools).toBe(tools)
    expect(fitted.dropped).toEqual([])
  })

  it('keeps the core browser tools in priority order within budget', async () => {
    const fitted = await fitToolsToContextWindow(catalogue(), 8192)
    expect(fitted.kept.slice(0, 2)).toEqual(['goal_complete', 'goal_blocked'])
    expect(fitted.kept).toContain('navigate')
    expect(fitted.kept).toContain('snapshot')
    expect(fitted.kept).toContain('act')
    expect(fitted.dropped).toContain('video')
    expect(fitted.dropped).toContain('plot')
    expect(fitted.dropped).toContain('evaluate')
    const size = Object.values(fitted.tools).reduce(
      (sum, t) =>
        sum +
        (t.description?.length ?? 0) +
        JSON.stringify(asSchema(t.inputSchema as never).jsonSchema).length,
      0,
    )
    // A quarter of the window, at four characters a token.
    expect(size).toBeLessThanOrEqual(8192)
  })

  it('shortens descriptions but keeps validation', async () => {
    const strict = tool({
      description: longText('Opens a page in the current tab.', 40),
      inputSchema: z.object({
        url: z.string().url().describe('x'.repeat(500)),
      }),
      execute: async () => 'ok',
    })
    const fitted = await fitToolsToContextWindow({ navigate: strict }, 8192)
    const slim = fitted.tools.navigate
    expect(slim.description?.length).toBeLessThanOrEqual(320)
    const schema = asSchema(slim.inputSchema as never)
    const json = (await schema.jsonSchema) as {
      properties: { url: { description: string } }
    }
    expect(json.properties.url.description.length).toBeLessThanOrEqual(140)
    const bad = await schema.validate?.({ url: 'not a url' })
    const good = await schema.validate?.({ url: 'https://example.com' })
    expect(bad?.success).toBe(false)
    expect(good?.success).toBe(true)
  })

  it('clips a tool result so one page cannot fill the window', async () => {
    const fitted = await fitToolsToContextWindow(catalogue(), 8192)
    const execute = fitted.tools.snapshot.execute
    if (!execute) throw new Error('snapshot lost its execute')
    const result = (await execute({ url: 'https://example.com' }, {
      toolCallId: 't1',
      messages: [],
    } as never)) as { content: Array<{ text: string }> }
    expect(result.content[0].text.length).toBeLessThan(10_200)
    expect(result.content[0].text).toContain('Output clipped')
  })

  it('drops the prompt sections that describe left-out tools', () => {
    const full = buildSystemPrompt({})
    const small = buildSystemPrompt({
      exclude: [...SMALL_CONTEXT_PROMPT_EXCLUDES],
    })
    expect(small.length).toBeLessThan(full.length)
    expect(small).not.toContain('<external_integrations>')
    expect(small).toContain('<execution>')
  })
})

describe('clipToolOutput', () => {
  it('leaves short output as it is', () => {
    const result = { content: [{ type: 'text', text: 'short' }] }
    expect(clipToolOutput(result, 100)).toBe(result)
    expect(clipToolOutput('short', 100)).toBe('short')
  })

  it('clips across several text parts and keeps other parts', () => {
    const image = { type: 'image', data: 'abc', mimeType: 'image/png' }
    const clipped = clipToolOutput(
      {
        content: [
          { type: 'text', text: 'a'.repeat(60) },
          image,
          { type: 'text', text: 'b'.repeat(60) },
        ],
      },
      100,
    ) as { content: Array<{ type: string; text?: string }> }
    expect(clipped.content[0].text).toBe('a'.repeat(60))
    expect(clipped.content[1]).toBe(image)
    expect(clipped.content[2].text?.startsWith('b'.repeat(40))).toBe(true)
    expect(clipped.content[2].text).toContain('Output clipped')
  })

  it('drops large structured output that repeats the text', () => {
    const clipped = clipToolOutput(
      {
        content: [{ type: 'text', text: 'ok' }],
        structuredContent: { rows: 'z'.repeat(500) },
      },
      100,
    ) as Record<string, unknown>
    expect(clipped.structuredContent).toBeUndefined()
  })
})

describe('shortenText', () => {
  it('cuts at a sentence end when one is close, not at a tiny first one', () => {
    expect(shortenText('One. Two three four five six.', 12)).toBe(
      'One. Two th…',
    )
    expect(shortenText('First sentence here. Second one.', 25)).toBe(
      'First sentence here.',
    )
  })

  it('cuts hard with an ellipsis when no sentence ends in range', () => {
    const out = shortenText('a'.repeat(50), 10)
    expect(out.length).toBe(10)
    expect(out.endsWith('…')).toBe(true)
  })
})

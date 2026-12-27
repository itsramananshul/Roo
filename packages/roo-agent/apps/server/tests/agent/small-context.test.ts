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
  rankTools,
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
    // 30% of the window at four characters a token, the gateway included,
    // with a little slack for left-out core names added to its list.
    expect(size).toBeLessThanOrEqual(Math.floor(8192 * 0.3 * 4) + 200)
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

  it('clips a workspace or sandbox result that carries text directly', () => {
    const result = {
      text: 'x'.repeat(200),
      isError: false,
    }
    const clipped = clipToolOutput(result, 100) as {
      text: string
      isError: boolean
    }
    expect(clipped.isError).toBe(false)
    expect(clipped.text.length).toBeLessThan(300)
    expect(clipped.text.startsWith('x'.repeat(100))).toBe(true)
    expect(clipped.text).toContain('Output clipped')
    const short = { text: 'ok', isError: true }
    expect(clipToolOutput(short, 100)).toBe(short)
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

describe('rankTools', () => {
  const catalogue = {
    audio: { description: 'Transcribe audio from a page.' },
    http_auth: {
      description: 'Answer an HTTP authentication challenge on a page.',
    },
    image_annotate: { description: 'Draw labels on an image of a page.' },
    mac_apps: { description: 'Control apps on a Mac.' },
    site_api: { description: 'Call a website API.' },
    math: { description: 'Exact math for a sum.' },
    screenshot: { description: 'Capture a screenshot of the page.' },
    download: { description: 'Download a file from a page.' },
    navigate: { description: 'Open a page.' },
  }

  it('does not let one-letter words fill the results', () => {
    expect(rankTools(catalogue, 'calculate a sum')[0]).toBe('math')
    expect(rankTools(catalogue, 'take a picture of the page')[0]).toBe(
      'screenshot',
    )
  })

  it('still finds common queries', () => {
    expect(rankTools(catalogue, 'take a screenshot')[0]).toBe('screenshot')
    expect(rankTools(catalogue, 'download a file')[0]).toBe('download')
  })

  it('ignores words that name an object property', () => {
    expect(rankTools(catalogue, 'constructor')).toEqual([])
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

describe('reaching the left-out tools', () => {
  const run = (
    tools: ToolSet,
    name: string,
    input: unknown,
  ): Promise<unknown> => {
    const execute = tools[name]?.execute
    if (!execute) throw new Error(`${name} has no execute`)
    return Promise.resolve(
      execute(input as never, { toolCallId: 't1', messages: [] } as never),
    )
  }

  it('adds tool_search and tool_run when tools are left out', async () => {
    const fitted = await fitToolsToContextWindow(catalogue(), 8192)
    expect(fitted.kept).toContain('tool_search')
    expect(fitted.kept).toContain('tool_run')
    expect(fitted.tools.tool_search.description).toContain('video')
    expect(fitted.tools.tool_search.description).toContain('evaluate')
  })

  it('does not add them when every tool fits', async () => {
    const fitted = await fitToolsToContextWindow(
      { navigate: fakeTool('navigate') },
      8192,
    )
    expect(fitted.kept).toEqual(['navigate'])
  })

  it('finds a left-out tool and shows its input', async () => {
    const fitted = await fitToolsToContextWindow(catalogue(), 8192)
    const found = (await run(fitted.tools, 'tool_search', {
      query: 'video',
    })) as string
    expect(found.startsWith('video:')).toBe(true)
    expect(found).toContain('"url"')
    const none = (await run(fitted.tools, 'tool_search', {
      query: 'zzzz',
    })) as string
    expect(none).toContain('No tool matches')
  })

  it('runs a left-out tool with its own validation and output format', async () => {
    let ran: unknown
    const tools: ToolSet = {
      ...catalogue(),
      plot: tool({
        description: 'Draws a chart.',
        inputSchema: z.object({ points: z.array(z.number()).min(1) }),
        execute: async (input) => {
          ran = input
          return { text: 'drawn' }
        },
        toModelOutput: ({ output }) => ({
          type: 'text',
          value: `chart: ${(output as { text: string }).text}`,
        }),
      }),
    }
    const fitted = await fitToolsToContextWindow(tools, 8192)
    const output = await run(fitted.tools, 'tool_run', {
      name: 'plot',
      input: { points: [1, 2] },
    })
    expect(ran).toEqual({ points: [1, 2] })
    const toModel = fitted.tools.tool_run.toModelOutput
    if (!toModel) throw new Error('tool_run lost toModelOutput')
    expect(
      await toModel({
        output,
        toolCallId: 't1',
        input: { name: 'plot', input: { points: [1, 2] } },
      } as never),
    ).toEqual({ type: 'text', value: 'chart: drawn' })

    await expect(
      run(fitted.tools, 'tool_run', { name: 'plot', input: { points: [] } }),
    ).rejects.toThrow('Invalid input for plot')
    await expect(
      run(fitted.tools, 'tool_run', { name: 'plott', input: {} }),
    ).rejects.toThrow('Did you mean plot')
  })
})

describe('small-model instructions', () => {
  it('are added last only for a small model', () => {
    const small = buildSystemPrompt({ smallModel: true })
    expect(small).toContain('<small_model>')
    expect(small).toContain('tool_search')
    expect(small.indexOf('<small_model>')).toBeGreaterThan(
      small.indexOf('<style>'),
    )
    expect(buildSystemPrompt({})).not.toContain('<small_model>')
  })
})

describe('running a small model tool calls in order', () => {
  it('runs parallel calls one at a time, in the order made', async () => {
    const events: string[] = []
    const slow = (name: string, ms: number) =>
      tool({
        description: `${name} tool.`,
        inputSchema: z.object({}),
        execute: async () => {
          events.push(`${name} start`)
          await new Promise((r) => setTimeout(r, ms))
          events.push(`${name} end`)
          return name
        },
      })
    const fitted = await fitToolsToContextWindow(
      {
        navigate: slow('navigate', 30),
        act: slow('act', 1),
        video: slow('video', 1),
      },
      8192,
    )
    const options = { toolCallId: 't', messages: [] } as never
    await Promise.all([
      fitted.tools.navigate.execute?.({} as never, options),
      fitted.tools.act.execute?.({} as never, options),
      fitted.tools.tool_run.execute?.(
        { name: 'video', input: {} } as never,
        options,
      ),
    ])
    expect(events).toEqual([
      'navigate start',
      'navigate end',
      'act start',
      'act end',
      'video start',
      'video end',
    ])
  })

  it('keeps going after a call fails', async () => {
    const fitted = await fitToolsToContextWindow(
      {
        navigate: tool({
          description: 'x',
          inputSchema: z.object({}),
          execute: async () => {
            throw new Error('boom')
          },
        }),
        act: tool({
          description: 'y',
          inputSchema: z.object({}),
          execute: async () => 'ok',
        }),
      },
      8192,
    )
    const options = { toolCallId: 't', messages: [] } as never
    const [first, second] = await Promise.allSettled([
      fitted.tools.navigate.execute?.({} as never, options),
      fitted.tools.act.execute?.({} as never, options),
    ])
    expect(first.status).toBe('rejected')
    expect(second).toEqual({ status: 'fulfilled', value: 'ok' })
  })
})

import { describe, expect, it } from 'bun:test'
import {
  type AnthropicComputerInput,
  buildComputerUseToolSet,
  type ComputerArgs,
  CurrentPage,
  computerUseFlavor,
  fromAnthropicAction,
  fromOpenAIAction,
  type McpResult,
  runActions,
} from '../../src/agent/computer-use'

describe('computerUseFlavor', () => {
  it('matches models with native computer use only', () => {
    expect(computerUseFlavor('anthropic', 'claude-opus-5-5')).toBe(
      'anthropic-toolset',
    )
    expect(computerUseFlavor('anthropic', 'claude-sonnet-5')).toBe(
      'anthropic-toolset',
    )
    expect(computerUseFlavor('anthropic', 'claude-opus-4-5-20251101')).toBe(
      'anthropic-20251124',
    )
    expect(computerUseFlavor('anthropic', 'claude-haiku-5-5')).toBeUndefined()
    expect(computerUseFlavor('openai', 'computer-use-preview')).toBe('openai')
    expect(computerUseFlavor('openai', 'gpt-4o')).toBeUndefined()
    // Gateways do not pass provider tools through.
    expect(
      computerUseFlavor('openrouter', 'anthropic/claude-opus-5-5'),
    ).toBeUndefined()
  })
})

describe('action mapping', () => {
  it('maps Anthropic actions, including zoom and held keys', () => {
    expect(
      fromAnthropicAction({
        action: 'left_click',
        coordinate: [5, 6],
        text: 'shift',
      }),
    ).toEqual([
      { action: 'click', button: 'left', coordinate: [5, 6], keys: 'shift' },
    ])
    expect(
      fromAnthropicAction({ action: 'triple_click', coordinate: [1, 2] }),
    ).toEqual([{ action: 'click', clicks: 3, coordinate: [1, 2] }])
    expect(
      fromAnthropicAction({ action: 'zoom', region: [0, 0, 100, 50] }),
    ).toEqual([{ action: 'zoom', region: [0, 0, 100, 50] }])
    expect(
      fromAnthropicAction({
        action: 'left_click_drag',
        start_coordinate: [1, 1],
        coordinate: [9, 9],
      }),
    ).toEqual([
      {
        action: 'drag',
        path: [
          [1, 1],
          [9, 9],
        ],
      },
    ])
    expect(
      fromAnthropicAction({
        action: 'scroll',
        coordinate: [3, 4],
        scroll_direction: 'up',
        scroll_amount: 2,
      }),
    ).toEqual([
      { action: 'scroll', coordinate: [3, 4], deltaX: 0, deltaY: -200 },
    ])
    expect(
      fromAnthropicAction({ action: 'key', text: 'Return', repeat: 3 }),
    ).toHaveLength(3)
    expect(() => fromAnthropicAction({ action: 'fly' })).toThrow('unsupported')
  })

  it('maps OpenAI actions', () => {
    expect(
      fromOpenAIAction({ type: 'click', button: 'wheel', x: 1, y: 2 }),
    ).toEqual([{ action: 'click', button: 'middle', coordinate: [1, 2] }])
    expect(fromOpenAIAction({ type: 'keypress', keys: ['CTRL', 'L'] })).toEqual(
      [{ action: 'key', keys: ['CTRL', 'L'] }],
    )
    expect(
      fromOpenAIAction({
        type: 'scroll',
        x: 10,
        y: 20,
        scrollX: 0,
        scrollY: 300,
      }),
    ).toEqual([
      { action: 'scroll', coordinate: [10, 20], deltaX: 0, deltaY: 300 },
    ])
    expect(() =>
      fromOpenAIAction({ type: 'click', button: 'back', x: 0, y: 0 }),
    ).toThrow('not supported')
  })
})

describe('runActions', () => {
  const runner =
    (calls: ComputerArgs[]) =>
    async (args: ComputerArgs): Promise<McpResult> => {
      calls.push(args)
      if (args.action === 'screenshot') {
        return {
          content: [
            { type: 'text', text: 'shot' },
            { type: 'image', data: 'AAAA', mimeType: 'image/png' },
          ],
        }
      }
      return { content: [{ type: 'text', text: `${args.action} ok` }] }
    }

  it('runs actions on the page and ends with a screenshot', async () => {
    const calls: ComputerArgs[] = []
    const result = await runActions(runner(calls), 7, [
      { action: 'click', coordinate: [1, 2] },
    ])
    expect(calls.map((c) => `${c.page}:${c.action}`)).toEqual([
      '7:click',
      '7:screenshot',
    ])
    expect(result.image?.data).toBe('AAAA')
    expect(result.isError).toBe(false)
  })

  it('stops at the first error', async () => {
    const calls: ComputerArgs[] = []
    const result = await runActions(
      async (args) => {
        calls.push(args)
        return {
          isError: true,
          content: [{ type: 'text', text: 'computer: refused' }],
        }
      },
      1,
      [
        { action: 'type', text: 'x' },
        { action: 'key', keys: 'Return' },
      ],
    )
    expect(calls).toHaveLength(1)
    expect(result).toEqual({ text: 'computer: refused', isError: true })
  })
})

describe('tool set', () => {
  const run = async (): Promise<McpResult> => ({ content: [] })

  it('adds a provider computer tool only for capable models', () => {
    const currentPage = new CurrentPage(1)
    expect(
      Object.keys(
        buildComputerUseToolSet({
          provider: 'anthropic',
          model: 'claude-opus-5-5',
          run,
          currentPage,
        }),
      ),
    ).toEqual(['computer'])
    expect(
      Object.keys(
        buildComputerUseToolSet({
          provider: 'openai',
          model: 'computer-use-preview',
          run,
          currentPage,
        }),
      ),
    ).toEqual(['computer'])
    expect(
      buildComputerUseToolSet({
        provider: 'google',
        model: 'gemini-3-pro',
        run,
        currentPage,
      }),
    ).toEqual({})
    expect(
      buildComputerUseToolSet({
        provider: 'anthropic',
        model: 'claude-opus-5-5',
        run: undefined,
        currentPage,
      }),
    ).toEqual({})
  })

  it('follows the page of the latest browser tool call', async () => {
    const currentPage = new CurrentPage(3)
    const tools = currentPage.track({
      navigate: {
        description: 'x',
        inputSchema: {} as never,
        execute: async () => 'ok',
      },
    } as never)
    const execute = tools.navigate?.execute as
      | ((a: unknown, o: unknown) => Promise<unknown>)
      | undefined
    if (!execute) throw new Error('navigate lost its execute')
    await execute({ page: 9 }, {})
    expect(currentPage.get()).toBe(9)
  })

  it('moves to a tab the agent opened', async () => {
    for (const userTab of [3, undefined]) {
      const currentPage = new CurrentPage(userTab)
      const tools = currentPage.track({
        tabs: {
          description: 'x',
          inputSchema: {} as never,
          execute: async () => ({
            content: [{ type: 'text', text: 'opened page 4' }],
            structuredContent: { page: 4 },
          }),
        },
      } as never)
      const execute = tools.tabs?.execute as unknown as (
        a: unknown,
        o: unknown,
      ) => Promise<unknown>
      await execute({ action: 'list' }, {})
      expect(currentPage.get()).toBe(userTab)
      await execute({ action: 'new', url: 'https://x.test' }, {})
      expect(currentPage.get()).toBe(4)
    }
  })

  function anthropicTool(run: (args: ComputerArgs) => Promise<McpResult>) {
    const { computer } = buildComputerUseToolSet({
      provider: 'anthropic',
      model: 'claude-opus-5-5',
      run,
      currentPage: new CurrentPage(1),
    })
    return computer?.execute as unknown as (
      input: AnthropicComputerInput,
      options: { messages: unknown[]; abortSignal?: AbortSignal },
    ) => Promise<{ text: string; isError: boolean }>
  }

  const reply: AnthropicComputerInput[] = [
    { action: 'left_click', coordinate: [5, 5] },
    { action: 'type', text: 'hello' },
    { action: 'key', text: 'Return' },
  ]

  it('runs the actions of one reply one after the other', async () => {
    const log: string[] = []
    const execute = anthropicTool(async ({ action }) => {
      log.push(`${action} starts`)
      await Bun.sleep(action === 'click' ? 20 : 1)
      log.push(`${action} ends`)
      return { content: [{ type: 'image', data: 'x' }] }
    })
    const messages: unknown[] = []
    await Promise.all(reply.map((input) => execute(input, { messages })))
    expect(log).toEqual([
      'click starts',
      'click ends',
      'type starts',
      'type ends',
      'key starts',
      'key ends',
    ])
  })

  it('does not type or press Return after a click that failed', async () => {
    const ran: string[] = []
    const execute = anthropicTool(async ({ action }) => {
      ran.push(action)
      return action === 'click'
        ? { isError: true, content: [{ type: 'text', text: 'covered' }] }
        : { content: [{ type: 'image', data: 'x' }] }
    })
    const messages: unknown[] = []
    const results = await Promise.all(
      reply.map((input) => execute(input, { messages })),
    )
    expect(ran).toEqual(['click'])
    expect(results.every((result) => result.isError)).toBe(true)
    // The next reply starts afresh.
    await execute({ action: 'screenshot' }, { messages: [] })
    expect(ran).toEqual(['click', 'screenshot'])
  })

  it('runs nothing more of a reply once the user stops it', async () => {
    const ran: string[] = []
    const stop = new AbortController()
    const execute = anthropicTool(async ({ action }) => {
      ran.push(action)
      stop.abort()
      return { content: [{ type: 'image', data: 'x' }] }
    })
    const options = { messages: [], abortSignal: stop.signal }
    await Promise.allSettled(reply.map((input) => execute(input, options)))
    expect(ran).toEqual(['click'])
  })
})

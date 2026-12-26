/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

/**
 * Provider-native computer use, for models trained on it.
 *
 * When the chat model supports Anthropic's computer tool (the 2026-08
 * toolset on Claude 5 models, computer_20251124 on Opus 4.5) or OpenAI's
 * computer tool, the agent gets that provider tool under the name `computer`
 * instead of Roo's generic one. Its actions are translated here into calls of
 * the browser `computer` tool (packages/browser-mcp/src/tools/computer.ts),
 * which runs through /mcp like every browser tool, so ownership and challenge
 * guards still apply. Coordinates stay in screenshot pixels end to end; the
 * browser tool scales them to CSS pixels.
 *
 * The page is the one the agent last used with any browser tool, else the
 * conversation's active tab.
 */

import { anthropic } from '@ai-sdk/anthropic'
import { openai } from '@ai-sdk/openai'
import { takeActTurn } from '@roo/browser-mcp/tools/act-queue'
import { LLM_PROVIDERS } from '@roo/shared/schemas/llm'
import type { Tool, ToolSet } from 'ai'

export type ComputerUseFlavor =
  | 'anthropic-toolset'
  | 'anthropic-20251124'
  | 'openai'

/**
 * Which native computer tool a model takes, from the providers' published
 * support lists (AI SDK docs for computerToolset_20260801, computer_20251124
 * and openai.tools.computer). Unknown models get none: they keep Roo's
 * generic `computer` tool.
 */
export function computerUseFlavor(
  provider: string,
  model: string,
): ComputerUseFlavor | undefined {
  const id = model.toLowerCase()
  if (provider === LLM_PROVIDERS.ANTHROPIC) {
    if (/^claude-(opus|sonnet|fable)-5(?![0-9])/.test(id)) {
      return 'anthropic-toolset'
    }
    if (/^claude-opus-4-8/.test(id)) return 'anthropic-toolset'
    if (/^claude-opus-4-5/.test(id)) return 'anthropic-20251124'
    return undefined
  }
  if (
    provider === LLM_PROVIDERS.OPENAI ||
    provider === LLM_PROVIDERS.CHATGPT_PRO
  ) {
    if (/^computer-use-preview/.test(id)) return 'openai'
    if (/^gpt-5\.([4-9]|\d{2,})/.test(id)) return 'openai'
  }
  return undefined
}

/** Arguments of the browser `computer` tool (see its schema). */
export interface ComputerArgs {
  page: number
  action:
    | 'screenshot'
    | 'zoom'
    | 'click'
    | 'mouse_move'
    | 'mouse_down'
    | 'mouse_up'
    | 'drag'
    | 'scroll'
    | 'type'
    | 'key'
    | 'hold_key'
    | 'wait'
    | 'cursor_position'
  coordinate?: [number, number]
  button?: 'left' | 'right' | 'middle'
  clicks?: number
  path?: [number, number][]
  deltaX?: number
  deltaY?: number
  text?: string
  keys?: string | string[]
  region?: [number, number, number, number]
  duration?: number
}

export type BrowserActionInput = Omit<ComputerArgs, 'page'>

interface McpContent {
  type: string
  text?: string
  data?: string
  mimeType?: string
}

export interface McpResult {
  content?: McpContent[]
  isError?: boolean
}

/** Screenshot pixels per Anthropic scroll "click". */
const SCROLL_STEP_PX = 100
const MAX_KEY_REPEAT = 50
const OPENAI_WAIT_S = 2

export interface AnthropicComputerInput {
  action: string
  coordinate?: [number, number]
  duration?: number
  region?: [number, number, number, number]
  repeat?: number
  scroll_amount?: number
  scroll_direction?: 'up' | 'down' | 'left' | 'right'
  start_coordinate?: [number, number]
  text?: string
}

/** One Anthropic computer action -> browser `computer` calls, in order. */
export function fromAnthropicAction(
  input: AnthropicComputerInput,
): BrowserActionInput[] {
  const at = input.coordinate && { coordinate: input.coordinate }
  // For clicks and scrolls, `text` names modifier keys to hold.
  const held = input.text ? { keys: input.text } : {}
  switch (input.action) {
    case 'screenshot':
      return [{ action: 'screenshot' }]
    case 'zoom':
      return [{ action: 'zoom', ...(input.region && { region: input.region }) }]
    case 'cursor_position':
      return [{ action: 'cursor_position' }]
    case 'left_click':
    case 'right_click':
    case 'middle_click':
      return [
        {
          action: 'click',
          button: input.action.split('_')[0] as 'left' | 'right' | 'middle',
          ...at,
          ...held,
        },
      ]
    case 'double_click':
    case 'triple_click':
      return [
        {
          action: 'click',
          clicks: input.action === 'double_click' ? 2 : 3,
          ...at,
          ...held,
        },
      ]
    case 'left_click_drag':
      if (!input.start_coordinate || !input.coordinate) {
        throw new Error('left_click_drag needs start_coordinate and coordinate')
      }
      return [
        { action: 'drag', path: [input.start_coordinate, input.coordinate] },
      ]
    case 'mouse_move':
      return [{ action: 'mouse_move', ...at }]
    case 'left_mouse_down':
      return [{ action: 'mouse_down', ...at }]
    case 'left_mouse_up':
      return [{ action: 'mouse_up', ...at }]
    case 'scroll': {
      const step = (input.scroll_amount ?? 3) * SCROLL_STEP_PX
      const direction = input.scroll_direction ?? 'down'
      return [
        {
          action: 'scroll',
          ...at,
          deltaX:
            direction === 'left' ? -step : direction === 'right' ? step : 0,
          deltaY: direction === 'up' ? -step : direction === 'down' ? step : 0,
          ...held,
        },
      ]
    }
    case 'type':
      return [{ action: 'type', text: input.text ?? '' }]
    case 'key': {
      const times = Math.min(Math.max(input.repeat ?? 1, 1), MAX_KEY_REPEAT)
      return Array.from({ length: times }, () => ({
        action: 'key' as const,
        keys: input.text ?? '',
      }))
    }
    case 'hold_key':
      return [
        {
          action: 'hold_key',
          keys: input.text ?? '',
          duration: input.duration ?? 1,
        },
      ]
    case 'wait':
      return [{ action: 'wait', duration: input.duration ?? 1 }]
    default:
      throw new Error(`unsupported computer action "${input.action}"`)
  }
}

export type OpenAIComputerAction =
  | { type: 'click'; button: string; x: number; y: number; keys?: string[] }
  | { type: 'double_click'; x: number; y: number; keys?: string[] }
  | { type: 'drag'; path: { x: number; y: number }[]; keys?: string[] }
  | { type: 'keypress'; keys: string[] }
  | { type: 'move'; x: number; y: number; keys?: string[] }
  | { type: 'screenshot' }
  | {
      type: 'scroll'
      x: number
      y: number
      scrollX: number
      scrollY: number
      keys?: string[]
    }
  | { type: 'type'; text: string }
  | { type: 'wait' }

const OPENAI_BUTTONS: Record<string, 'left' | 'right' | 'middle'> = {
  left: 'left',
  right: 'right',
  wheel: 'middle',
}

/** One OpenAI computer action -> browser `computer` calls. */
export function fromOpenAIAction(
  action: OpenAIComputerAction,
): BrowserActionInput[] {
  const keys =
    'keys' in action && action.keys?.length ? { keys: action.keys } : {}
  switch (action.type) {
    case 'click': {
      const button = OPENAI_BUTTONS[action.button]
      if (!button) {
        throw new Error(
          `the ${action.button} mouse button is not supported; use navigate back/forward instead`,
        )
      }
      return [
        { action: 'click', button, coordinate: [action.x, action.y], ...keys },
      ]
    }
    case 'double_click':
      return [
        {
          action: 'click',
          clicks: 2,
          coordinate: [action.x, action.y],
          ...keys,
        },
      ]
    case 'drag':
      return [
        {
          action: 'drag',
          path: action.path.map((p): [number, number] => [p.x, p.y]),
          ...keys,
        },
      ]
    case 'keypress':
      return [{ action: 'key', keys: action.keys }]
    case 'move':
      return [{ action: 'mouse_move', coordinate: [action.x, action.y] }]
    case 'screenshot':
      return [{ action: 'screenshot' }]
    case 'scroll':
      return [
        {
          action: 'scroll',
          coordinate: [action.x, action.y],
          deltaX: action.scrollX,
          deltaY: action.scrollY,
          ...keys,
        },
      ]
    case 'type':
      return [{ action: 'type', text: action.text }]
    case 'wait':
      return [{ action: 'wait', duration: OPENAI_WAIT_S }]
  }
}

function resultText(result: McpResult): string {
  return (result.content ?? [])
    .filter((part) => part.type === 'text' && part.text)
    .map((part) => part.text)
    .join('\n')
}

function resultImage(result: McpResult): McpContent | undefined {
  return (result.content ?? []).find(
    (part) => part.type === 'image' && part.data,
  )
}

/** Calls the browser `computer` tool and returns its MCP result. */
export type ComputerRunner = (
  args: ComputerArgs,
  abortSignal?: AbortSignal,
) => Promise<McpResult>

/**
 * Runs a list of browser actions on the current page; then, unless the last
 * one already returned an image, takes a screenshot (what these models
 * expect after every action).
 */
export async function runActions(
  run: ComputerRunner,
  page: number,
  actions: readonly BrowserActionInput[],
  abortSignal?: AbortSignal,
): Promise<{ text: string; image?: McpContent; isError: boolean }> {
  const notes: string[] = []
  let last: McpResult = {}
  for (const action of actions) {
    last = await run({ page, ...action }, abortSignal)
    const text = resultText(last)
    if (text) notes.push(text)
    if (last.isError) return { text: notes.join('\n'), isError: true }
  }
  let image = resultImage(last)
  if (!image) {
    const shot = await run({ page, action: 'screenshot' }, abortSignal)
    if (shot.isError) {
      return { text: [...notes, resultText(shot)].join('\n'), isError: true }
    }
    image = resultImage(shot)
  }
  return { text: notes.join('\n'), ...(image && { image }), isError: false }
}

/** Remembers the page of the agent's latest browser tool call. */
export class CurrentPage {
  /**
   * @param userTab the user's tab, until a browser tool uses a page
   * @param used the page last used by the agent this one replaces
   */
  constructor(
    private readonly userTab?: number,
    private used?: number,
  ) {}

  get(): number | undefined {
    return this.used ?? this.userTab
  }

  /** The page a browser tool last used; undefined when none was. */
  get lastUsed(): number | undefined {
    return this.used
  }

  /**
   * Wraps tools so any call with a numeric `page` argument updates it, and
   * so does a new tab, whose page id is only in the answer.
   */
  track(tools: ToolSet): ToolSet {
    const tracked: ToolSet = {}
    for (const [name, original] of Object.entries(tools)) {
      const execute = original.execute
      tracked[name] = execute
        ? ({
            ...original,
            execute: async (args: unknown, options: unknown) => {
              const call = args as { page?: unknown; action?: unknown } | null
              if (typeof call?.page === 'number') this.used = call.page
              const result = await (
                execute as (a: unknown, o: unknown) => unknown
              )(args, options)
              if (name === 'tabs' && call?.action === 'new') {
                const opened = (
                  result as { structuredContent?: { page?: unknown } } | null
                )?.structuredContent?.page
                if (typeof opened === 'number') this.used = opened
              }
              return result
            },
          } as Tool)
        : original
    }
    return tracked
  }
}

function needPage(current: CurrentPage): number {
  const page = current.get()
  if (page === undefined) {
    throw new Error(
      'No page yet: open or pick a tab with the tabs or navigate tool, then use the computer tool.',
    )
  }
  return page
}

type ToolOutput =
  | { type: 'error-text'; value: string }
  | {
      type: 'content'
      value: (
        | { type: 'text'; text: string }
        | { type: 'image-data'; data: string; mediaType: string }
      )[]
    }

function toAnthropicOutput(result: {
  text: string
  image?: McpContent
  isError: boolean
}): ToolOutput {
  if (result.isError)
    return { type: 'error-text', value: result.text || 'The action failed.' }
  return {
    type: 'content',
    value: [
      ...(result.text ? [{ type: 'text' as const, text: result.text }] : []),
      ...(result.image?.data
        ? [
            {
              type: 'image-data' as const,
              data: result.image.data,
              mediaType: result.image.mimeType ?? 'image/png',
            },
          ]
        : []),
    ],
  }
}

let toolSets = 0

/**
 * Runs the computer calls of one agent one after the other. A model sends
 * several in one reply (click, type, Return) and the AI SDK starts them all
 * at once. When one fails, the rest of that reply does not run: its text or
 * Return would land somewhere else.
 */
function inOrder<Input, Result extends { isError: boolean }>(
  execute: (
    input: Input,
    page: number,
    abortSignal?: AbortSignal,
  ) => Promise<Result>,
  currentPage: CurrentPage,
) {
  const queue = `computer-use-${++toolSets}`
  // The AI SDK hands every call of one reply the same `messages` array.
  let failedReply: unknown
  return async (
    input: Input,
    options: { abortSignal?: AbortSignal; messages?: unknown },
  ): Promise<Result | { text: string; isError: true }> => {
    // Now, not in turn: a later call of this reply may move to another page.
    const page = needPage(currentPage)
    const { abortSignal, messages } = options
    return takeActTurn(queue, abortSignal, async () => {
      if (messages !== undefined && messages === failedReply) {
        return {
          text: 'Not run, because an earlier computer action in this turn failed.',
          isError: true,
        }
      }
      try {
        const result = await execute(input, page, abortSignal)
        if (result.isError) failedReply = messages
        return result
      } catch (error) {
        failedReply = messages
        throw error
      }
    })
  }
}

/**
 * The provider computer tool for this model, keyed `computer` so it replaces
 * Roo's generic one; empty when the model has no native computer use.
 */
export function buildComputerUseToolSet(options: {
  provider: string
  model: string
  run: ComputerRunner | undefined
  currentPage: CurrentPage
}): ToolSet {
  const flavor = computerUseFlavor(options.provider, options.model)
  const run = options.run
  if (!flavor || !run) return {}

  if (flavor === 'openai') {
    return {
      computer: openai.tools.computer({
        execute: async (input, { abortSignal }) => {
          const page = needPage(options.currentPage)
          // Safety checks the model raises (e.g. a suspected injection) are
          // for the user to acknowledge; do not act on them blindly.
          const actions = input.pendingSafetyChecks.length
            ? []
            : input.actions.flatMap((action) =>
                fromOpenAIAction(action as OpenAIComputerAction),
              )
          const result = await runActions(run, page, actions, abortSignal)
          if (result.isError || !result.image?.data) {
            throw new Error(result.text || 'The computer action failed.')
          }
          return {
            output: {
              type: 'computer_screenshot' as const,
              imageUrl: `data:${result.image.mimeType ?? 'image/png'};base64,${result.image.data}`,
            },
          }
        },
      }) as Tool,
    }
  }

  const execute = inOrder(
    (input: AnthropicComputerInput, page, abortSignal) =>
      runActions(run, page, fromAnthropicAction(input), abortSignal),
    options.currentPage,
  )
  const toModelOutput = ({
    output,
  }: {
    output: Awaited<ReturnType<typeof execute>>
  }) => toAnthropicOutput(output)

  if (flavor === 'anthropic-toolset') {
    return {
      computer: anthropic.tools.computerToolset_20260801({
        execute,
        toModelOutput,
      }) as Tool,
    }
  }
  return {
    computer: anthropic.tools.computer_20251124({
      // Advisory: real screenshots may be smaller; coordinates always
      // follow the latest screenshot (see the browser computer tool).
      displayWidthPx: 1280,
      displayHeightPx: 800,
      enableZoom: true,
      execute,
      toModelOutput,
    }) as Tool,
  }
}

/** Adapts an MCP client tool (`internalMcp.tools.computer`) into a ComputerRunner. */
export function mcpComputerRunner(
  tool: Tool | undefined,
): ComputerRunner | undefined {
  const execute = tool?.execute
  if (!execute) return undefined
  let calls = 0
  return async (args, abortSignal) =>
    (await (execute as (a: unknown, o: unknown) => Promise<unknown>)(args, {
      toolCallId: `computer-adapter-${++calls}`,
      messages: [],
      ...(abortSignal && { abortSignal }),
    })) as McpResult
}

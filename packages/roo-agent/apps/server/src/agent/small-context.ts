/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Fits the agent's request to a model with a small context window, such as a
 * local Ollama model configured for 8K tokens.
 *
 * The full catalogue (about 90 tools, ~40K tokens of schemas) plus the system
 * prompt does not fit such a window. A server like Ollama then silently drops
 * the start of the prompt, so the model never sees its instructions or most of
 * its tools. In a window somewhat larger it fits, but leaves no room for the
 * work, so every step but the last is dropped again. For both the agent instead
 * gets the core browser tools, with long descriptions shortened (validation
 * unchanged), chosen in priority order until the tool budget is spent, and each
 * tool's output is clipped so one large page cannot fill the window on its own.
 *
 * Every other tool stays reachable: two small gateway tools, tool_search and
 * tool_run, let the model look up any left-out tool's input and run it, so a
 * small model has the whole catalogue without paying for it up front.
 */

import { asSchema, jsonSchema, type ToolSet, tool } from 'ai'
import { z } from 'zod'
import { computeBudget } from './compaction'

/** Windows below this many tokens always get the fitted request. */
export const SMALL_CONTEXT_WINDOW = 32_768
/** Tokens the full request must leave for the work, or it is fitted too. */
const MIN_WORK_TOKENS = 8_192
/** Measured on the full request: 138K characters are 30.8K tokens. */
const REQUEST_CHARS_PER_TOKEN = 4.5

/**
 * The browser core a small model needs, most important first: open pages,
 * read them, act on them, manage tabs, then memory and asking the user.
 */
export const SMALL_CONTEXT_CORE_TOOLS = [
  'navigate',
  'snapshot',
  'act',
  'read',
  'tabs',
  'recall',
  'find',
  'wait',
  'history',
  'ask_user',
  'ask_user_wait',
] as const

/** Gateway tools that reach every tool a fitted request leaves out. */
export const TOOL_SEARCH_NAME = 'tool_search'
export const TOOL_RUN_NAME = 'tool_run'

/** Tiny tools a run cannot end without when a goal is set; always kept. */
const ALWAYS_KEPT_TOOLS = ['goal_complete', 'goal_blocked'] as const

/** Prompt sections that only describe tools a fitted request leaves out. */
export const SMALL_CONTEXT_PROMPT_EXCLUDES = [
  'external-integrations',
  'nudges',
] as const

/**
 * Extra instructions for a small model, placed last in the prompt where it
 * attends best. A 4B model shown the page text tends to answer from it and
 * report the clicks it never made; it also does not guess that tools beyond
 * the listed ones exist.
 */
export const SMALL_MODEL_INSTRUCTIONS = `<small_model>
You control a real browser through your tools. Nothing on a page changes unless you call a tool; page text in the message only shows what is there.
- To click, pick an option, type or submit: call snapshot to get element refs, then act with page, kind and ref. Then check the result.
- When the user asks you to do something on a page, do it with tools, step by step, until it is done. Do not only tell them the answer.
- To answer a multiple-choice question: decide the answer first, click that one option once, and check the result shows it [checked]. Do not click other options after that. Then click the button that submits it.
- Never say you clicked, selected, filled, submitted or saved anything unless a tool result in this conversation shows it happened. If none of your tools can do what was asked, say so plainly; never pretend it is done.
- You have more tools than the ones listed (new tabs, bookmarks, downloads, screenshots, files, Python and more). When you need one, call ${TOOL_SEARCH_NAME} with what you need, then ${TOOL_RUN_NAME}.
</small_model>`

/** Rough characters per token for English and JSON. */
const CHARS_PER_TOKEN = 4
/** Share of the window the tool definitions (gateway included) may take. */
const TOOL_BUDGET_SHARE = 0.3
/** Share of the window one tool result may take. */
const TOOL_OUTPUT_SHARE = 0.3
const TOOL_DESCRIPTION_MAX_CHARS = 320
const PROPERTY_DESCRIPTION_MAX_CHARS = 140

/** Whether `requestTokens` of prompt and tools leave too little of the window. */
function needsFitting(contextWindow: number, requestTokens: number): boolean {
  if (!Number.isFinite(contextWindow) || contextWindow <= 0) return false
  if (contextWindow < SMALL_CONTEXT_WINDOW) return true
  const room = computeBudget(contextWindow).threshold - requestTokens
  return room < MIN_WORK_TOKENS
}

/** The longest run of whole sentences within `max`, or a hard cut. */
export function shortenText(text: string, max: number): string {
  const trimmed = text.trim()
  if (trimmed.length <= max) return trimmed
  const head = trimmed.slice(0, max)
  const end = Math.max(
    head.lastIndexOf('. '),
    head.lastIndexOf('.\n'),
    head.lastIndexOf('? '),
    head.lastIndexOf('! '),
  )
  if (end >= max * 0.4) return head.slice(0, end + 1)
  return `${head.slice(0, max - 1).trimEnd()}…`
}

/** A copy of a JSON schema with every long description shortened. */
export function shortenSchemaDescriptions(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(shortenSchemaDescriptions)
  if (!schema || typeof schema !== 'object') return schema
  const copy: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(schema)) {
    copy[key] =
      key === 'description' && typeof value === 'string'
        ? shortenText(value, PROPERTY_DESCRIPTION_MAX_CHARS)
        : shortenSchemaDescriptions(value)
  }
  return copy
}

const clipNote = (maxChars: number) =>
  `\n\n[Output clipped to ${maxChars} characters to fit this model's context window. Use find, or read one part of the page, for the rest.]`

/** Caps the text a tool returns at `maxChars`, keeping its shape. */
export function clipToolOutput(result: unknown, maxChars: number): unknown {
  if (typeof result === 'string') {
    return result.length > maxChars
      ? result.slice(0, maxChars) + clipNote(maxChars)
      : result
  }
  if (!result || typeof result !== 'object') return result
  const record = result as Record<string, unknown>
  if (Array.isArray(record.content)) {
    let remaining = maxChars
    let clipped = false
    const content = record.content.map((part: unknown) => {
      if (
        !part ||
        typeof part !== 'object' ||
        (part as { type?: unknown }).type !== 'text' ||
        typeof (part as { text?: unknown }).text !== 'string'
      ) {
        return part
      }
      const text = (part as { text: string }).text
      if (text.length <= remaining) {
        remaining -= text.length
        return part
      }
      clipped = true
      const kept = text.slice(0, Math.max(0, remaining))
      remaining = 0
      return { ...(part as object), text: kept + clipNote(maxChars) }
    })
    const next: Record<string, unknown> = { ...record, content }
    // Structured output repeats the text in another form; drop it when large.
    if (
      record.structuredContent !== undefined &&
      JSON.stringify(record.structuredContent).length > maxChars
    ) {
      delete next.structuredContent
    }
    return clipped || next.structuredContent !== record.structuredContent
      ? next
      : result
  }
  if (typeof record.text === 'string' && record.text.length > maxChars) {
    return {
      ...record,
      text: record.text.slice(0, maxChars) + clipNote(maxChars),
    }
  }
  return result
}

type AnyTool = ToolSet[string]

/**
 * Runs tool calls one at a time, in the order the model made them. A small
 * model sends "click the option" and "click Submit" as parallel calls; run at
 * once, their input events interleave on the page and neither lands.
 */
export function createToolQueue(): <T>(run: () => Promise<T>) => Promise<T> {
  let tail: Promise<unknown> = Promise.resolve()
  return (run) => {
    const result = tail.then(run, run)
    tail = result.catch(() => undefined)
    return result
  }
}

type ToolQueue = ReturnType<typeof createToolQueue>

async function slimTool(
  tool: AnyTool,
  maxOutputChars: number,
  inOrder: ToolQueue,
): Promise<{ tool: AnyTool; size: number }> {
  const original = asSchema(tool.inputSchema as never)
  const schemaJson = shortenSchemaDescriptions(await original.jsonSchema)
  const description =
    typeof tool.description === 'string'
      ? shortenText(tool.description, TOOL_DESCRIPTION_MAX_CHARS)
      : tool.description
  const execute = tool.execute
  const slim = {
    ...tool,
    description,
    inputSchema: jsonSchema(schemaJson as never, {
      validate: original.validate,
    }),
    ...(execute && {
      execute: (...args: Parameters<typeof execute>) =>
        inOrder(async () =>
          clipToolOutput(await execute(...args), maxOutputChars),
        ),
    }),
  } as AnyTool
  const size =
    (description?.length ?? 0) + JSON.stringify(schemaJson ?? {}).length
  return { tool: slim, size }
}

const SEARCH_RESULT_LIMIT = 5

function words(text: string): string[] {
  return text.toLowerCase().match(/[a-z0-9]+/g) ?? []
}

/** Words too common to say what tool the model needs. */
const QUERY_STOP_WORDS = new Set([
  'a',
  'an',
  'and',
  'are',
  'as',
  'at',
  'be',
  'by',
  'can',
  'do',
  'does',
  'for',
  'from',
  'how',
  'i',
  'in',
  'is',
  'it',
  'its',
  'me',
  'my',
  'of',
  'on',
  'or',
  'our',
  'that',
  'the',
  'their',
  'this',
  'to',
  'use',
  'using',
  'we',
  'what',
  'when',
  'where',
  'which',
  'who',
  'why',
  'with',
  'you',
  'your',
])

/** Plain words a small model uses for a tool's own word for it. */
const QUERY_SYNONYMS: Record<string, readonly string[]> = {
  calculate: ['math', 'compute', 'evaluate'],
  calculation: ['math', 'compute', 'evaluate'],
  picture: ['screenshot', 'image'],
  photo: ['screenshot', 'image'],
  arithmetic: ['math', 'calculate'],
  sum: ['math', 'calculate'],
}

/** The query words that carry meaning, with plain-word synonyms. */
function queryTerms(query: string): string[] {
  const terms = new Set<string>()
  for (const word of words(query)) {
    if (word.length < 2 || QUERY_STOP_WORDS.has(word)) continue
    terms.add(word)
    if (Object.hasOwn(QUERY_SYNONYMS, word)) {
      for (const synonym of QUERY_SYNONYMS[word]) terms.add(synonym)
    }
  }
  return [...terms]
}

/** Tools ranked by how well their name and description match `query`. */
export function rankTools(
  catalogue: Record<string, { description?: string }>,
  query: string,
): string[] {
  const terms = queryTerms(query)
  const scored = Object.entries(catalogue).map(([name, entry]) => {
    const nameWords = words(name.replace(/_/g, ' '))
    const descWords = new Set(words(entry.description ?? ''))
    let score = 0
    for (const term of terms) {
      if (name.toLowerCase() === term) score += 10
      if (nameWords.some((w) => w === term)) score += 5
      else if (
        term.length >= 2 &&
        nameWords.some((w) => w.startsWith(term) || term.startsWith(w))
      )
        score += 3
      if (descWords.has(term)) score += 1
    }
    return { name, score }
  })
  return scored
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score || a.name.localeCompare(b.name))
    .map((entry) => entry.name)
}

/**
 * tool_search and tool_run over `hidden`: the tools a fitted request leaves
 * out. tool_run checks the input against the tool's own schema, then runs the
 * tool itself, so its approvals, errors and output format are unchanged.
 */
async function buildGatewayTools(
  hidden: ToolSet,
  maxOutputChars: number,
  inOrder: ToolQueue,
): Promise<ToolSet> {
  const entries: Record<string, { description?: string; schema: unknown }> = {}
  for (const [name, original] of Object.entries(hidden)) {
    entries[name] = {
      description:
        typeof original.description === 'string'
          ? shortenText(original.description, TOOL_DESCRIPTION_MAX_CHARS)
          : undefined,
      schema: shortenSchemaDescriptions(
        await asSchema(original.inputSchema as never).jsonSchema,
      ),
    }
  }
  const names = Object.keys(hidden).sort()
  const describe = (name: string) =>
    `${name}: ${entries[name].description ?? ''}\ninput: ${JSON.stringify(entries[name].schema)}`

  const toolSearch = tool({
    description: `Find one of your other tools by what it does, then run it with ${TOOL_RUN_NAME}. Returns each match's description and input. Other tools: ${names.join(', ')}.`,
    inputSchema: z.object({
      query: z
        .string()
        .describe(
          'What you need, e.g. "screenshot", "download file", or a tool name.',
        ),
    }),
    execute: async ({ query }) => {
      const matches = rankTools(entries, query).slice(0, SEARCH_RESULT_LIMIT)
      if (matches.length === 0) {
        return `No tool matches "${query}". Other tools: ${names.join(', ')}.`
      }
      return clipToolOutput(
        `${matches.map(describe).join('\n\n')}\n\nRun one with ${TOOL_RUN_NAME} {"name": "<tool>", "input": {...}}.`,
        maxOutputChars,
      )
    },
  })

  const runHidden = async (
    name: string,
    input: Record<string, unknown> | undefined,
    options: Parameters<NonNullable<AnyTool['execute']>>[1],
  ) => {
    const original = hidden[name]
    if (!original?.execute) {
      const close = rankTools(entries, name).slice(0, 3)
      throw new Error(
        `There is no tool named "${name}" to run.${close.length > 0 ? ` Did you mean ${close.join(', ')}?` : ''} Use ${TOOL_SEARCH_NAME} to find one.`,
      )
    }
    const schema = asSchema(original.inputSchema as never)
    const checked = schema.validate
      ? await schema.validate(input ?? {})
      : { success: true as const, value: input ?? {} }
    if (!checked.success) {
      throw new Error(
        `Invalid input for ${name}: ${checked.error.message}\nExpected input: ${JSON.stringify(entries[name].schema)}`,
      )
    }
    return clipToolOutput(
      await original.execute(checked.value as never, options),
      maxOutputChars,
    )
  }

  const toolRun = tool({
    description: `Run one of your other tools by name. Use ${TOOL_SEARCH_NAME} first to see its input.`,
    inputSchema: z.object({
      name: z.string().describe('The tool name, e.g. "screenshot".'),
      input: z
        .record(z.string(), z.unknown())
        .optional()
        .describe("The tool's input object."),
    }),
    execute: ({ name, input }, options) =>
      inOrder(() => runHidden(name, input, options)),
    toModelOutput: async ({ output, toolCallId, input }) => {
      const original = hidden[input.name]
      if (original?.toModelOutput) {
        return original.toModelOutput({
          output,
          toolCallId,
          input: input.input ?? {},
        } as never)
      }
      return typeof output === 'string'
        ? { type: 'text' as const, value: output }
        : { type: 'json' as const, value: (output ?? null) as never }
    },
  })

  return { [TOOL_SEARCH_NAME]: toolSearch, [TOOL_RUN_NAME]: toolRun } as ToolSet
}

/** The `{"type":"function",...}` wrapper a chat template puts around each tool. */
const TOOL_WRAPPER_CHARS = 60

/** Characters the tools in `set` take in a request, wrappers included. */
export async function toolRequestSize(set: ToolSet): Promise<number> {
  return (await toolSetSize(set)) + Object.keys(set).length * TOOL_WRAPPER_CHARS
}

/** Characters of each tool's description and input schema in `set`. */
export async function toolSetSize(set: ToolSet): Promise<number> {
  let size = 0
  for (const entry of Object.values(set)) {
    size +=
      (typeof entry.description === 'string' ? entry.description.length : 0) +
      JSON.stringify(
        (await asSchema(entry.inputSchema as never).jsonSchema) ?? {},
      ).length
  }
  return size
}

export interface FittedTools {
  /** False when the window holds the full request and `tools` is unchanged. */
  fitted: boolean
  tools: ToolSet
  kept: string[]
  dropped: string[]
  /** Tokens of the full request: `promptChars` and all of the given tools. */
  fullRequestTokens: number
}

/**
 * The tool set to send for `contextWindow`. A window with room for all of them
 * next to a system prompt of `promptChars` gets `tools` unchanged; a smaller one
 * gets the core tools that fit its budget, slimmed and with clipped output, plus
 * tool_search and tool_run to reach all the rest.
 */
export async function fitToolsToContextWindow(
  tools: ToolSet,
  contextWindow: number,
  promptChars = 0,
): Promise<FittedTools> {
  const fullRequestTokens = Math.ceil(
    (promptChars + (await toolRequestSize(tools))) / REQUEST_CHARS_PER_TOKEN,
  )
  if (!needsFitting(contextWindow, fullRequestTokens)) {
    return {
      fitted: false,
      tools,
      kept: Object.keys(tools),
      dropped: [],
      fullRequestTokens,
    }
  }
  const budgetChars = Math.floor(
    contextWindow * TOOL_BUDGET_SHARE * CHARS_PER_TOKEN,
  )
  const maxOutputChars = Math.floor(
    contextWindow * TOOL_OUTPUT_SHARE * CHARS_PER_TOKEN,
  )
  const fitted: ToolSet = {}
  const inOrder = createToolQueue()
  // Room for the gateway that reaches everything outside the core.
  const core = new Set<string>([
    ...ALWAYS_KEPT_TOOLS,
    ...SMALL_CONTEXT_CORE_TOOLS,
  ])
  const outsideCore: ToolSet = {}
  for (const [name, entry] of Object.entries(tools)) {
    if (!core.has(name)) outsideCore[name] = entry
  }
  let used =
    Object.keys(outsideCore).length > 0
      ? await toolSetSize(
          await buildGatewayTools(outsideCore, maxOutputChars, inOrder),
        )
      : 0
  for (const name of ALWAYS_KEPT_TOOLS) {
    const tool = tools[name]
    if (!tool) continue
    const slim = await slimTool(tool, maxOutputChars, inOrder)
    fitted[name] = slim.tool
    used += slim.size
  }
  for (const name of SMALL_CONTEXT_CORE_TOOLS) {
    const tool = tools[name]
    if (!tool) continue
    const slim = await slimTool(tool, maxOutputChars, inOrder)
    // The first core tool always goes in, so the model can still browse.
    const isFirstCore = !SMALL_CONTEXT_CORE_TOOLS.some((core) => core in fitted)
    if (!isFirstCore && used + slim.size > budgetChars) continue
    fitted[name] = slim.tool
    used += slim.size
  }
  const dropped = Object.keys(tools).filter((name) => !(name in fitted))
  if (dropped.length > 0) {
    const hidden: ToolSet = {}
    for (const name of dropped) hidden[name] = tools[name]
    Object.assign(
      fitted,
      await buildGatewayTools(hidden, maxOutputChars, inOrder),
    )
  }
  return {
    fitted: true,
    tools: fitted,
    kept: Object.keys(fitted),
    dropped,
    fullRequestTokens,
  }
}

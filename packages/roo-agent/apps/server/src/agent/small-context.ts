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
 * its tools. Below SMALL_CONTEXT_WINDOW the agent instead gets the core browser
 * tools, with long descriptions shortened (validation unchanged), chosen in
 * priority order until the tool budget is spent, and each tool's output is
 * clipped so one large page cannot fill the window on its own.
 */

import { asSchema, jsonSchema, type ToolSet } from 'ai'

/** Windows below this many tokens get the fitted request. */
export const SMALL_CONTEXT_WINDOW = 32_768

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

/** Tiny tools a run cannot end without when a goal is set; always kept. */
const ALWAYS_KEPT_TOOLS = ['goal_complete', 'goal_blocked'] as const

/** Prompt sections that only describe tools a fitted request leaves out. */
export const SMALL_CONTEXT_PROMPT_EXCLUDES = [
  'external-integrations',
  'nudges',
] as const

/** Rough characters per token for English and JSON. */
const CHARS_PER_TOKEN = 4
/** Share of the window the tool definitions may take. */
const TOOL_BUDGET_SHARE = 0.25
/** Share of the window one tool result may take. */
const TOOL_OUTPUT_SHARE = 0.3
const TOOL_DESCRIPTION_MAX_CHARS = 320
const PROPERTY_DESCRIPTION_MAX_CHARS = 140

export function isSmallContextWindow(contextWindow: number): boolean {
  return (
    Number.isFinite(contextWindow) &&
    contextWindow > 0 &&
    contextWindow < SMALL_CONTEXT_WINDOW
  )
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
  if (!Array.isArray(record.content)) return result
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

type AnyTool = ToolSet[string]

async function slimTool(
  tool: AnyTool,
  maxOutputChars: number,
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
      execute: async (...args: Parameters<typeof execute>) =>
        clipToolOutput(await execute(...args), maxOutputChars),
    }),
  } as AnyTool
  const size =
    (description?.length ?? 0) + JSON.stringify(schemaJson ?? {}).length
  return { tool: slim, size }
}

export interface FittedTools {
  tools: ToolSet
  kept: string[]
  dropped: string[]
}

/**
 * The tool set to send for `contextWindow`. A large window gets `tools`
 * unchanged; a small one gets the core tools that fit its budget, slimmed and
 * with clipped output.
 */
export async function fitToolsToContextWindow(
  tools: ToolSet,
  contextWindow: number,
): Promise<FittedTools> {
  if (!isSmallContextWindow(contextWindow)) {
    return { tools, kept: Object.keys(tools), dropped: [] }
  }
  const budgetChars = Math.floor(
    contextWindow * TOOL_BUDGET_SHARE * CHARS_PER_TOKEN,
  )
  const maxOutputChars = Math.floor(
    contextWindow * TOOL_OUTPUT_SHARE * CHARS_PER_TOKEN,
  )
  const fitted: ToolSet = {}
  let used = 0
  for (const name of ALWAYS_KEPT_TOOLS) {
    const tool = tools[name]
    if (!tool) continue
    const slim = await slimTool(tool, maxOutputChars)
    fitted[name] = slim.tool
    used += slim.size
  }
  for (const name of SMALL_CONTEXT_CORE_TOOLS) {
    const tool = tools[name]
    if (!tool) continue
    const slim = await slimTool(tool, maxOutputChars)
    // The first core tool always goes in, so the model can still browse.
    const isFirstCore = !SMALL_CONTEXT_CORE_TOOLS.some((core) => core in fitted)
    if (!isFirstCore && used + slim.size > budgetChars) continue
    fitted[name] = slim.tool
    used += slim.size
  }
  const kept = Object.keys(fitted)
  return {
    tools: fitted,
    kept,
    dropped: Object.keys(tools).filter((name) => !(name in fitted)),
  }
}

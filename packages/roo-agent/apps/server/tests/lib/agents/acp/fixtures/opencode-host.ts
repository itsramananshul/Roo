/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Stand-ins for how OpenCode loads a plugin and decides about a tool, after
 * its sources (1.19.6 and 2.6.7). The real OpenCode is never started.
 */

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

type Setting = string | Record<string, string | Record<string, string>>

export interface OpenCodeSettings {
  shell?: string
  permission?: Setting
  mcp?: Record<string, unknown>
  agent?: Record<string, { disable?: boolean; permission?: Setting }>
  plugin?: unknown[]
}

type Rule = { tool: string; pattern: string; action: string }

function match(text: string, pattern: string): boolean {
  let source = pattern
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*')
    .replace(/\?/g, '.')
  if (source.endsWith(' .*')) source = `${source.slice(0, -3)}( .*)?`
  return new RegExp(`^${source}$`, 's').test(text)
}

/** permission/index.ts: fromConfig */
function rules(setting: Setting = {}): Rule[] {
  const tools = typeof setting === 'string' ? { '*': setting } : setting
  return Object.entries(tools).flatMap(([tool, value]) =>
    typeof value === 'string'
      ? [{ tool, pattern: '*', action: value }]
      : Object.entries(value).map(([pattern, action]) => ({
          tool,
          pattern,
          action,
        })),
  )
}

const DEFAULTS: Setting = {
  '*': 'allow',
  doom_loop: 'ask',
  external_directory: { '*': 'ask' },
  question: 'deny',
  read: { '*': 'allow', '*.env': 'ask' },
}

/** agent/agent.ts: what each of OpenCode's own agents adds. */
const NATIVE: Record<string, Setting> = {
  build: { question: 'allow' },
  plan: {
    question: 'allow',
    edit: { '*': 'deny', '.opencode/plans/*.md': 'allow' },
  },
  explore: { '*': 'deny', grep: 'allow', bash: 'allow', read: 'allow' },
}

/** What OpenCode 1 decides: the last rule that matches. */
export function decide1(
  settings: OpenCodeSettings,
  tool: string,
  pattern = '*',
  agent = 'build',
): string | undefined {
  return [
    ...rules(DEFAULTS),
    ...rules(NATIVE[agent]),
    ...rules(settings.permission),
    ...rules(settings.agent?.[agent]?.permission),
  ].findLast((rule) => match(tool, rule.tool) && match(pattern, rule.pattern))
    ?.action
}

interface Plugin {
  id: string
  server(
    input: unknown,
    options: unknown,
  ): Promise<{
    config(settings: OpenCodeSettings): Promise<void>
    'tool.execute.before'(
      call: { tool: string },
      output: { args: unknown },
    ): Promise<void>
    event(input: { event: unknown }): Promise<void>
  }>
  setup(context: unknown): Promise<void>
}

/** The plugin an inline configuration names, with its options. */
export async function pluginOf(
  content: string | undefined,
): Promise<{ plugin: Plugin; options: unknown }> {
  const { plugin: entries } = JSON.parse(content ?? '{}')
  const [address, options] = entries.at(-1)
  const folder = fileURLToPath(address)
  const { main } = JSON.parse(
    readFileSync(join(folder, 'package.json'), 'utf8'),
  )
  const { default: plugin } = await import(join(folder, main))
  return { plugin, options }
}

/** Starts the plugin as OpenCode 2 does; returns its way to decide. */
export async function start2(content: string | undefined) {
  const { plugin, options } = await pluginOf(content)
  type Evaluate = {
    action: string
    effect: string
    metadata?: Record<string, unknown>
  }
  let hook = (_event: Evaluate) => {}
  await plugin.setup({
    options,
    permission: {
      hook: async (name: string, callback: typeof hook) => {
        if (name === 'evaluate') hook = callback
      },
    },
  })
  return (
    action: string,
    effect: string,
    metadata?: Record<string, unknown>,
  ) => {
    const event = { action, effect, metadata }
    hook(event)
    return event.effect
  }
}

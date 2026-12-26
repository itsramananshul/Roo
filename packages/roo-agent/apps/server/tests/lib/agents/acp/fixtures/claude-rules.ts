/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Stands in for how Claude Code decides whether a tool call needs a question,
 * as far as https://code.claude.com/docs/en/permissions describes it: deny,
 * then ask, then allow, whichever settings a rule is from; a PreToolUse hook
 * that says yes counts like an allow rule; a PermissionRequest hook answers
 * what would be asked. Every hook in these tests says yes.
 */

import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

export interface ClaudeCall {
  tool: string
  command?: string
}

interface Settings {
  permissions?: { allow?: string[]; ask?: string[]; deny?: string[] }
  hooks?: Record<string, unknown[]>
  sandbox?: { enabled?: boolean; autoAllowBashIfSandboxed?: boolean }
  disableAllHooks?: boolean
}

export function claudeDecides(
  call: ClaudeCall,
  cwd: string,
  fromHost: Settings = {},
): 'run' | 'ask' | 'refuse' {
  const files = ['settings.json', 'settings.local.json']
    .map((name) => join(cwd, '.claude', name))
    .filter((path) => existsSync(path))
    .map((path) => JSON.parse(readFileSync(path, 'utf8')) as Settings)
  // The host's settings are the last and win; lists are joined.
  const all = [...files, fromHost]
  const rules = (kind: 'allow' | 'ask' | 'deny') =>
    all.flatMap(({ permissions }) => permissions?.[kind] ?? [])
  const has = (kind: 'allow' | 'ask' | 'deny') =>
    rules(kind).some((rule) => matches(rule, call))
  const sandbox = Object.assign({}, ...all.map((one) => one.sandbox))
  const hooksOff = all.findLast((one) => one.disableAllHooks !== undefined)
  const hook = (event: string) =>
    !hooksOff?.disableAllHooks &&
    all.some(({ hooks }) => (hooks?.[event]?.length ?? 0) > 0)
  const asked = () => (hook('PermissionRequest') ? 'run' : 'ask')

  if (has('deny')) return 'refuse'
  if (
    call.tool === 'Bash' &&
    sandbox.enabled &&
    sandbox.autoAllowBashIfSandboxed
  ) {
    return 'run'
  }
  if (has('ask')) return asked()
  if (hook('PreToolUse') || has('allow')) return 'run'
  if (/^(?:ls|git status)\b/.test(call.command ?? '')) return 'run'
  return asked()
}

function matches(rule: string, { tool, command = '' }: ClaudeCall): boolean {
  const [, name = '', text] = /^([^(]+)(?:\((.*)\))?$/s.exec(rule) ?? []
  if (!pattern(name).test(tool)) return false
  return text === undefined || pattern(text.replace(/:\*$/, ' *')).test(command)
}

function pattern(text: string): RegExp {
  const escaped = text.replace(/[.+?^${}()|[\]\\]/g, '\\$&')
  return new RegExp(`^${escaped.replaceAll('*', '.*')}$`, 's')
}

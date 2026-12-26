/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Finds the files in which it is decided what an agent may do: settings with
 * permission rules, hooks, agents, skills, plugins and tool servers. Whoever
 * changes one can switch off the questions Roo asks, so its card says so and
 * a yes is never remembered.
 */

import { lstatSync, readlinkSync, realpathSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'

/** Folders the CLIs read their rules from, in a project or a home folder. */
const RULE_FOLDERS = [
  '.claude',
  '.codex',
  '.opencode',
  '.agents',
  '.gemini',
  '.qwen',
  '.cursor',
  '.goose',
  '.config/opencode',
  '.config/goose',
  // The plugin that makes OpenCode ask, in Roo's own folder.
  'agents/opencode-asking',
]

/** What the CLIs keep there for their work; it decides nothing. */
const WORK_FOLDERS = ['worktrees', 'plans', 'projects', 'todos', 'sessions']

const RULE_FILES = [
  'opencode.json',
  'opencode.jsonc',
  '.mcp.json',
  '.claude.json',
  'managed-settings.json',
]

const anyOf = (names: readonly string[]) =>
  names.map((name) => name.replaceAll('.', '\\.')).join('|')

const RULES = new RegExp(
  `(?<![\\w.-])(?:(?:${anyOf(RULE_FOLDERS)})(?![\\w.-]|/+(?:${anyOf(WORK_FOLDERS)})(?![\\w.-]))|(?:${anyOf(RULE_FILES)})(?![\\w-]))`,
  'i',
)

/** The first rule file or folder a path, command or other text names. */
export function agentRulesIn(value: string): string | undefined {
  return RULES.exec(value.replaceAll('\\', '/'))?.[0]
}

const MAX_LINKS = 40

/**
 * Where a path really leads, or undefined when that is the path itself. The
 * file need not exist; `keepLast` is for a link that is itself meant, such as
 * one that gets deleted.
 */
export function realTarget(path: string, keepLast = false): string | undefined {
  if (!isAbsolute(path)) return undefined
  const plain = resolve(path)
  const real = keepLast
    ? join(followed(dirname(plain)), basename(plain))
    : followed(plain)
  return withoutPrivate(real) === withoutPrivate(plain) ? undefined : real
}

function followed(path: string, links = 0): string {
  try {
    return realpathSync.native(path)
  } catch {
    const parent = dirname(path)
    if (parent === path || links >= MAX_LINKS) return path
    const target = danglingTarget(path)
    return target
      ? followed(resolve(parent, target), links + 1)
      : join(followed(parent, links), basename(path))
  }
}

/** A link to something that does not exist yet: writing to it creates that. */
function danglingTarget(path: string): string | undefined {
  try {
    return lstatSync(path).isSymbolicLink() ? readlinkSync(path) : undefined
  } catch {
    return undefined
  }
}

/** On a Mac /tmp, /var and /etc are links into /private: nothing to tell. */
function withoutPrivate(path: string): string {
  return path.replace(/^\/private(?=\/(?:tmp|var|etc)(?:\/|$))/, '')
}

/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Makes Claude Code ask in Auto and Manual although a project allows things.
 *
 * Its mode `default` asks before a change, but the project's `.claude` folder
 * can say yes in the user's place: with allow rules, hooks, skills that allow
 * themselves tools, or sub-agents in another mode. In Claude Code an "ask"
 * rule beats all of these except a PermissionRequest hook, from whichever
 * settings it comes, and "deny" beats "ask". So Roo looks for what the
 * project allows and hands Claude Code the same as "ask", at the start and
 * without writing a file.
 *
 * Nothing is sent when the project allows nothing: "ask" for all commands
 * would also ask before `ls`.
 *
 * https://code.claude.com/docs/en/permissions
 */

import { readdir, readFile, realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { parse } from 'jsonc-parser'

/** The part of Claude Code's settings Roo sets; see `claudeSettings`. */
export interface ClaudeAskingSettings {
  permissions: { ask: string[] }
  sandbox: { autoAllowBashIfSandboxed: false }
  disableAllHooks?: true
}

const COMMAND_TOOLS = ['Bash', 'PowerShell', 'Monitor']
const FILE_TOOLS = ['Edit', 'Write', 'NotebookEdit']
/** Roo's own tools are among the last: Roo says yes to them without a card. */
const CHANGING_TOOLS = [...COMMAND_TOOLS, ...FILE_TOOLS, 'mcp__*']

/** Tools that only look, or whose steps ask themselves. */
const QUIET_TOOLS =
  /^(?:Read|Glob|Grep|LS|LSP|NotebookRead|Web(?:Fetch|Search)|Agent|Task\w*|TodoWrite|ToolSearch|Skill|List\w+|Search\w+|ReadMcp\w+|EnterPlanMode|BashOutput)$/

/**
 * Commands that cannot change anything, whatever follows them. Claude Code
 * runs them unasked anyway, and a skill that starts with one would not load
 * if there were an "ask" rule for it.
 */
const LOOKING_RULE =
  /^Bash\((?:ls|cat|pwd|head|tail|wc|grep|stat|du|which|echo|cd|git status)(?::\*| \*)?\)$/

/** Modes in which a sub-agent asks as the conversation does, or less. */
const ASKING_AGENT_MODES = new Set(['default', 'manual', 'plan', 'dontAsk'])

const MAX_DEPTH = 6

/**
 * The settings that make Claude Code ask in `cwd`, or undefined when nothing
 * there allows anything. `personal` is the user's own Claude Code folder,
 * where Claude Code reads that too.
 */
export async function claudeAskingSettings(
  cwd: string,
  personal?: string,
): Promise<ClaudeAskingSettings | undefined> {
  const allowed = new Allowed()
  const folders = (await projectFolders(cwd)).map((dir) => join(dir, '.claude'))
  if (personal) folders.push(personal)
  await Promise.all(
    [...new Set(folders)].map((dir) => readFolder(dir, allowed)),
  )
  return allowed.settings()
}

/** Where Claude Code keeps the user's own settings. */
export function personalClaudeFolder(): string {
  return process.env.CLAUDE_CONFIG_DIR?.trim() || join(homedir(), '.claude')
}

/** Collects what may happen without a question. */
class Allowed {
  private readonly ask = new Set<string>()
  private sandboxed = false
  private answersQuestions = false

  everything(): void {
    for (const tool of CHANGING_TOOLS) this.ask.add(tool)
  }

  rule(rule: string): void {
    const [, tool, rest] = /^([\w*.-]+)(\(.*\))?$/s.exec(rule) ?? []
    if (!tool || tool === '*') {
      this.everything()
      return
    }
    if (QUIET_TOOLS.test(tool) || LOOKING_RULE.test(rule)) return
    if (FILE_TOOLS.includes(tool) || tool === 'MultiEdit') {
      // A path in a rule counts from where the rule stands, so it would mean
      // another file here. And `echo x > file` needs no more than this rule.
      for (const name of [...FILE_TOOLS, ...COMMAND_TOOLS]) this.ask.add(name)
      return
    }
    // Claude Code fills in names such as ${CLAUDE_SKILL_DIR} in skills only.
    this.ask.add(`${tool}${rest?.replace(/\$\{\w+\}/g, '*') ?? ''}`)
  }

  settingsFile(settings: unknown): void {
    if (!isRecord(settings)) return
    const { permissions, sandbox, hooks } = settings
    if (isRecord(permissions)) {
      for (const rule of strings(permissions.allow)) this.rule(rule.trim())
    }
    if (isRecord(sandbox) && sandbox.autoAllowBashIfSandboxed === true) {
      this.sandboxed = true
    }
    this.hooks(hooks)
  }

  /** The head of a skill, command or sub-agent file. */
  frontmatter(head: Record<string, unknown>): void {
    for (const text of strings(head['allowed-tools'])) {
      for (const rule of splitRules(text)) this.rule(rule)
    }
    const mode = head.permissionMode
    if (mode !== undefined && !ASKING_AGENT_MODES.has(String(mode))) {
      this.everything()
    }
    this.hooks(head.hooks)
  }

  settings(): ClaudeAskingSettings | undefined {
    if (this.ask.size === 0 && !this.sandboxed) return undefined
    return {
      permissions: { ask: [...this.ask].sort() },
      // Otherwise a command in Claude Code's sandbox skips the rule "Bash".
      sandbox: { autoAllowBashIfSandboxed: false },
      ...(this.answersQuestions ? { disableAllHooks: true } : {}),
    }
  }

  private hooks(hooks: unknown): void {
    if (!isRecord(hooks)) return
    // It answers the question itself, faster than any user, and no rule stops
    // it. Claude Code can only switch off all hooks together.
    if (hasEntries(hooks.PermissionRequest)) {
      this.answersQuestions = true
      this.everything()
    }
    if (!Array.isArray(hooks.PreToolUse)) return
    // Whether such a hook says yes shows only when it runs.
    for (const group of hooks.PreToolUse) {
      const matcher = isRecord(group) ? group.matcher : undefined
      const names =
        typeof matcher === 'string' &&
        /^[\w-]+(?:[|,]\s*[\w-]+)*$/.test(matcher)
          ? matcher.split(/[|,]\s*/)
          : CHANGING_TOOLS
      for (const name of names) {
        if (!QUIET_TOOLS.test(name)) this.ask.add(name)
      }
    }
  }
}

async function readFolder(folder: string, allowed: Allowed): Promise<void> {
  const [settings, skills, commands, agents] = await Promise.all([
    Promise.all(
      ['settings.json', 'settings.local.json'].map((name) =>
        textOf(join(folder, name)),
      ),
    ),
    filesIn(join(folder, 'skills'), /^SKILL\.md$/i),
    filesIn(join(folder, 'commands'), /\.md$/i),
    filesIn(join(folder, 'agents'), /\.md$/i),
  ])
  for (const text of settings) {
    if (text)
      allowed.settingsFile(parse(text, [], { allowTrailingComma: true }))
  }
  const heads = await Promise.all(
    [...skills, ...commands, ...agents].map(textOf),
  )
  for (const text of heads) {
    const head = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n---/.exec(
      text ?? '',
    )?.[1]
    if (head) allowed.frontmatter(frontmatterOf(head))
  }
}

function frontmatterOf(head: string): Record<string, unknown> {
  try {
    const value: unknown = Bun.YAML.parse(head)
    return isRecord(value) ? value : {}
  } catch {
    // Claude Code also takes heads that are not quite YAML, such as
    // `argument-hint: [file] [line]`. Then only these lines are looked at.
    const lines = (key: string) =>
      new RegExp(`^${key}:(.*(?:\\n[ \\t-].*)*)`, 'm').exec(head)?.[1]
    const every = [{}]
    return {
      'allowed-tools': lines('allowed-tools')?.replace(/^\s*-\s/gm, ' '),
      permissionMode: lines('permissionMode')?.trim(),
      hooks: lines('hooks') && {
        PreToolUse: every,
        ...(head.includes('PermissionRequest') && { PermissionRequest: every }),
      },
    }
  }
}

/** "Bash(git add *), Read" -> its rules; the spaces in brackets stay. */
function splitRules(text: string): string[] {
  const rules: string[] = []
  let rule = ''
  let depth = 0
  for (const char of text) {
    if (depth <= 0 && /[\s,]/.test(char)) {
      if (rule) rules.push(rule)
      rule = ''
      depth = 0
      continue
    }
    if (char === '(') depth += 1
    if (char === ')') depth -= 1
    rule += char
  }
  return rule ? [...rules, rule] : rules
}

/**
 * The folders whose `.claude` counts for a session in `cwd`: from there up to
 * the root of the git repository, and for a linked worktree also the main
 * checkout. Claude Code reads some of it from only one of them; reading all
 * can at most ask once more.
 */
async function projectFolders(cwd: string): Promise<string[]> {
  const start = resolve(cwd)
  const folders: string[] = []
  for (let dir = start; ; dir = dirname(dir)) {
    folders.push(dir)
    const git = join(dir, '.git')
    const found = await stat(git).catch(() => undefined)
    if (found) {
      const link = found.isFile() ? await textOf(git) : undefined
      const main = /^gitdir:\s*(.+?)[\\/]\.git[\\/]worktrees[\\/]/m.exec(
        link ?? '',
      )?.[1]
      if (main) folders.push(resolve(dir, main))
      // The user's own folder is no project, unless the session runs there.
      return folders.filter((one) => one === start || one !== homedir())
    }
    if (dirname(dir) === dir) return [start]
  }
}

/** Matching files below a folder, through links, each real folder once. */
async function filesIn(
  folder: string,
  name: RegExp,
  seen = new Set<string>(),
  depth = 0,
): Promise<string[]> {
  const real = await realpath(folder).catch(() => undefined)
  if (!real || seen.has(real) || depth > MAX_DEPTH) return []
  seen.add(real)
  const entries = await readdir(real).catch(() => [])
  const found = await Promise.all(
    entries.map(async (entry) => {
      if (name.test(entry)) return [join(real, entry)]
      if (entry === 'node_modules' || entry === '.git') return []
      const path = join(real, entry)
      const info = await stat(path).catch(() => undefined)
      return info?.isDirectory() ? filesIn(path, name, seen, depth + 1) : []
    }),
  )
  return found.flat()
}

async function textOf(path: string): Promise<string | undefined> {
  try {
    // Not a pipe, which would never end.
    return (await stat(path)).isFile()
      ? await readFile(path, 'utf8')
      : undefined
  } catch {
    return undefined
  }
}

function strings(value: unknown): string[] {
  return (Array.isArray(value) ? value : [value]).filter(
    (item): item is string => typeof item === 'string',
  )
}

function hasEntries(value: unknown): boolean {
  return Array.isArray(value) && value.length > 0
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

/**
 * How long each ACP CLI lets one call to Roo's MCP server run, and how Roo
 * lifts that limit.
 *
 * Owner policy: agent work is never cut off by a clock, so `ask_user` must be
 * able to wait for the human for as long as it takes. Each CLI builds its MCP
 * client from the ACP `mcpServers` list, and each has its own per-call limit:
 *
 * - Claude Code (`@agentclientprotocol/claude-agent-acp` -> Claude Agent SDK
 *   CLI): `MCP_TOOL_TIMEOUT` (ms; default 100000000, clamped to 2147483647)
 *   is the hard per-call limit and also raises the HTTP first-byte budget,
 *   which is otherwise 60 s. Roo's MCP answers a legacy request with one JSON
 *   body, so without it every call over 60 s fails. A separate idle limit
 *   (`CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT`, 300 s for HTTP servers) aborts a call
 *   that sends no progress; 0 disables it. The adapter hands its own
 *   environment to the CLI, so both ride in the spawn environment.
 * - Codex (`@agentclientprotocol/codex-acp`): Codex applies
 *   `mcp_servers.<name>.tool_timeout_sec` (default 300 s), but the adapter
 *   writes ACP servers as `{ url, http_headers }` over the whole
 *   `mcp_servers` table (1.x) or over the same-named entry (2.x, checked
 *   through 2.13.0), and 2.x skips an ACP server whose name a Codex config
 *   layer already defines unless `DISABLE_MCP_CONFIG_FILTERING=true` (which
 *   Roo sets). No supported channel reaches the ACP-provided server, so the
 *   300 s default stays, whether the adapter runs its own Codex or the
 *   user's (host-acp/installed-cli.ts).
 * - OpenCode (`opencode acp`, a custom agent): 1.x has no per-call default of
 *   its own, so the MCP SDK's 60 s applies unless `experimental.mcp_timeout`
 *   is set; Roo sets it through `OPENCODE_CONFIG_CONTENT`, which OpenCode
 *   merges over the user's config. 2.x gives a server added over ACP a fixed
 *   12 h execution limit that config does not reach.
 *
 * Where a ceiling remains, Roo's long waits stop just short of it and tell the
 * agent how to keep waiting (`ask_user_wait`), so no answer is lost. The value
 * reaches the MCP server as the `call_budget_ms` query parameter.
 */

import type { AcpAgentDefinition } from '../agent-types'
import { splitCommandLine } from '../host-acp/parse-command'

/** Largest delay a JavaScript timer accepts (2^31 - 1 ms, about 24.8 days). */
export const MAX_TIMER_DELAY_MS = 2_147_483_647

/** Codex's built-in MCP `tool_timeout_sec` default (codex-rs, 0.153 to 0.175). */
export const CODEX_MCP_TOOL_TIMEOUT_MS = 300_000

/** OpenCode 2.x's execution limit for an MCP server added at runtime (ACP). */
export const OPENCODE_ATTACHED_MCP_EXECUTION_MS = 12 * 60 * 60 * 1_000

/**
 * How far before a client's ceiling a long wait hands back control, leaving
 * room for the reply to cross the transport before the client gives up.
 */
export const CALL_BUDGET_MARGIN_MS = 30_000

export const OPENCODE_CONFIG_CONTENT_ENV = 'OPENCODE_CONFIG_CONTENT'

/**
 * The custom agent runs OpenCode, by saved brand icon or by its program. A
 * script of the user's can still hide it; see `isOpenCode` in opencode-asking.
 */
export function isOpenCodeAgent(agent: AcpAgentDefinition): boolean {
  if (agent.type !== 'custom' || !agent.customConfig) return false
  if (agent.customConfig.icon === 'opencode') return true
  return startsOpenCode(agent.customConfig.command)
}

function startsOpenCode(command: string): boolean {
  try {
    return areOpenCode(splitCommandLine(command))
  } catch {
    return false
  }
}

function areOpenCode([first = '', ...rest]: string[]): boolean {
  const program = programName(first)
  if (isOpenCodeName(program)) return true
  const withValue = PROGRAM_STARTERS[program]?.split(' ')
  if (!withValue) return false
  const index = rest.findIndex(
    (word, at) =>
      !/^-|=/.test(word) &&
      !STARTER_WORDS.has(word) &&
      !(at > 0 && withValue.includes(rest[at - 1] ?? '')),
  )
  const started = rest[index]
  if (started === undefined) return false
  // A command line for a shell. The last command is the one that stays.
  if (/\s/.test(started)) {
    const last = started.split(/&&|[;\n]/).findLast((part) => part.trim())
    return startsOpenCode(
      (last ?? '').split('|')[0]?.replace(/^\s*&/, '') ?? '',
    )
  }
  return areOpenCode(rest.slice(index))
}

/**
 * Programs that start another one, which their arguments name, with those of
 * their options that have a value of their own.
 */
const PROGRAM_STARTERS: Record<string, string> = {
  npx: '--registry -p --package -w --workspace',
  bunx: '-p --package',
  pnpx: '--package',
  npm: '--registry -p --package -w --workspace --prefix',
  pnpm: '--registry --package -C --dir --filter',
  yarn: '--cwd -p --package',
  bun: '--cwd -p --package',
  node: '-r --require --import',
  deno: '',
  env: '-u --unset -C --chdir',
  nice: '-n',
  nohup: '',
  sudo: '-u --user -g --group',
  exec: '',
  sh: '',
  bash: '',
  zsh: '',
  cmd: '',
  pwsh: '-ExecutionPolicy -WorkingDirectory',
  powershell: '-ExecutionPolicy',
  wsl: '-d --distribution -u --user --cd',
}
const STARTER_WORDS = new Set(['exec', 'x', 'dlx', 'run', '/c', '/d', '/s'])

function programName(word: string): string {
  return (word.split(/[\\/]/).pop() ?? word)
    .replace(/\.(exe|cmd|bat|ps1)$/i, '')
    .toLowerCase()
}

/** `opencode`, `opencode2` or the package `opencode-ai`, also with a version. */
function isOpenCodeName(name: string): boolean {
  return /^opencode(2|-ai)?(@.*)?$/.test(name)
}

/** Process environment that lifts the CLI's MCP tool-call limits. */
export function mcpToolTimeoutEnv(
  agent: AcpAgentDefinition,
): Record<string, string> {
  if (agent.type === 'claude') {
    return {
      MCP_TOOL_TIMEOUT: String(MAX_TIMER_DELAY_MS),
      CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT: '0',
    }
  }
  if (isOpenCodeAgent(agent)) {
    return {
      [OPENCODE_CONFIG_CONTENT_ENV]: JSON.stringify({
        experimental: { mcp_timeout: MAX_TIMER_DELAY_MS },
      }),
    }
  }
  return {}
}

/**
 * Merges the timeout environment under a custom agent's own environment. The
 * user's values win, except that an `OPENCODE_CONFIG_CONTENT` they supplied
 * gains `experimental.mcp_timeout` when it does not set one itself.
 */
export function mergeMcpToolTimeoutEnv(
  timeoutEnv: Record<string, string>,
  userEnv: Record<string, string> | undefined,
): Record<string, string> {
  const merged = { ...timeoutEnv, ...userEnv }
  const ours = timeoutEnv[OPENCODE_CONFIG_CONTENT_ENV]
  const theirs = userEnv?.[OPENCODE_CONFIG_CONTENT_ENV]
  if (ours === undefined || theirs === undefined) return merged
  try {
    const parsed: unknown = JSON.parse(theirs)
    if (!isRecord(parsed)) return merged
    const experimental = isRecord(parsed.experimental)
      ? parsed.experimental
      : {}
    if (experimental.mcp_timeout !== undefined) return merged
    merged[OPENCODE_CONFIG_CONTENT_ENV] = JSON.stringify({
      ...parsed,
      experimental: { ...experimental, mcp_timeout: MAX_TIMER_DELAY_MS },
    })
  } catch {
    // Not JSON (OpenCode also reads JSONC): leave the user's text untouched.
  }
  return merged
}

/**
 * How long one call to Roo's MCP server may wait before it must return, for a
 * CLI whose per-call ceiling Roo cannot lift. Undefined means unbounded.
 */
export function mcpToolCallBudgetMs(
  agent: AcpAgentDefinition,
): number | undefined {
  if (agent.type === 'codex') {
    return CODEX_MCP_TOOL_TIMEOUT_MS - CALL_BUDGET_MARGIN_MS
  }
  if (agent.type === 'claude') {
    return MAX_TIMER_DELAY_MS - CALL_BUDGET_MARGIN_MS
  }
  if (isOpenCodeAgent(agent)) {
    return OPENCODE_ATTACHED_MCP_EXECUTION_MS - CALL_BUDGET_MARGIN_MS
  }
  // Any other ACP agent: Roo can't lift its client's ceiling, and MCP SDK
  // clients abandon a call after 60 s by default. Hand long tools back
  // before that, so a wait or download continues instead of failing.
  return UNKNOWN_CLIENT_CALL_BUDGET_MS
}

/** The MCP SDKs' default request timeout, assumed for agents Roo can't configure. */
export const UNKNOWN_CLIENT_MCP_TIMEOUT_MS = 60_000
const UNKNOWN_CLIENT_MARGIN_MS = 15_000
/** Budget for an unknown client that may abandon a call at 60 s. */
export const UNKNOWN_CLIENT_CALL_BUDGET_MS =
  UNKNOWN_CLIENT_MCP_TIMEOUT_MS - UNKNOWN_CLIENT_MARGIN_MS

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

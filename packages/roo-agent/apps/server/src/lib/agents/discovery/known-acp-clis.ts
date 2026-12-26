/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

/**
 * The coding-agent CLIs the "Scan & refresh" action knows how to turn into ACP
 * agents. Each entry says which executables identify the CLI and how Roo would
 * run it:
 *
 * - `builtin` CLIs (Claude Code, Codex) map to the server's own adapter types,
 *   which launch the pinned `@agentclientprotocol/*` adapter package rather
 *   than the CLI itself (see host-acp/config.ts). The adapter then drives the
 *   installed CLI when it is at least as new as the one the adapter ships
 *   (host-acp/installed-cli.ts).
 * - Everything else becomes a `custom` agent whose command is the CLI plus its
 *   ACP mode. The flag or subcommand that starts ACP has changed between
 *   releases of several CLIs, so each lists candidates and the scan keeps the
 *   first one the installed binary's own `--help` advertises (or, for one the
 *   CLI hides there, `<subcommand> --help`). A CLI whose help advertises none
 *   is reported but never added: guessing a launch command would save an agent
 *   that cannot answer.
 */

export type AcpInvocation =
  /**
   * `<bin> <name>`, advertised as a subcommand line in the help text. With
   * `hidden`, the CLI has it but leaves it out of that list, so the scan also
   * asks for the subcommand's own help.
   */
  | { kind: 'subcommand'; name: string; hidden?: true }
  /** `<bin> <flag>`, advertised verbatim in the help text. */
  | { kind: 'flag'; flag: string }

export interface KnownAcpCli {
  /** Stable id, also used as the custom agent's brand icon key. */
  kind: string
  /** Name given to an agent the scan creates. */
  name: string
  /** Executable names that identify the CLI, in preference order. */
  bins: readonly string[]
  launch:
    | { type: 'builtin'; agentType: 'claude' | 'codex' }
    | { type: 'custom'; invocations: readonly AcpInvocation[] }
  /**
   * Substrings of a saved custom command that mean the same CLI is already set
   * up through an adapter package (e.g. `npx -y …/codex-acp`).
   */
  adapterHints?: readonly string[]
  /**
   * Other ways a saved custom command can name the same CLI: its package for
   * `npx` and the like, or another command name it installs.
   */
  savedAs?: readonly string[]
}

export const KNOWN_ACP_CLIS: readonly KnownAcpCli[] = [
  {
    kind: 'claude',
    name: 'Claude Code',
    bins: ['claude'],
    launch: { type: 'builtin', agentType: 'claude' },
    adapterHints: ['claude-agent-acp', 'claude-code-acp'],
  },
  {
    kind: 'codex',
    name: 'Codex',
    bins: ['codex'],
    launch: { type: 'builtin', agentType: 'codex' },
    adapterHints: ['codex-acp'],
  },
  {
    kind: 'opencode',
    name: 'OpenCode',
    bins: ['opencode'],
    savedAs: ['opencode-ai'],
    launch: {
      type: 'custom',
      invocations: [{ kind: 'subcommand', name: 'acp' }],
    },
  },
  {
    kind: 'gemini',
    name: 'Gemini CLI',
    bins: ['gemini'],
    savedAs: ['@google/gemini-cli'],
    launch: {
      type: 'custom',
      invocations: [
        { kind: 'flag', flag: '--acp' },
        { kind: 'flag', flag: '--experimental-acp' },
      ],
    },
  },
  {
    kind: 'qwen',
    name: 'Qwen Code',
    bins: ['qwen'],
    savedAs: ['@qwen-code/qwen-code'],
    launch: {
      type: 'custom',
      invocations: [
        { kind: 'flag', flag: '--acp' },
        { kind: 'flag', flag: '--experimental-acp' },
      ],
    },
  },
  {
    kind: 'goose',
    name: 'Goose',
    bins: ['goose'],
    launch: {
      type: 'custom',
      invocations: [{ kind: 'subcommand', name: 'acp' }],
    },
  },
  {
    kind: 'cursor',
    name: 'Cursor Agent',
    bins: ['cursor-agent'],
    savedAs: ['agent acp'],
    launch: {
      type: 'custom',
      invocations: [
        { kind: 'subcommand', name: 'acp', hidden: true },
        { kind: 'flag', flag: '--acp' },
      ],
    },
  },
  {
    kind: 'kimi',
    name: 'Kimi CLI',
    bins: ['kimi'],
    savedAs: ['@moonshot-ai/kimi-code', 'kimi-cli'],
    launch: {
      type: 'custom',
      invocations: [
        { kind: 'subcommand', name: 'acp' },
        { kind: 'flag', flag: '--acp' },
      ],
    },
  },
  {
    kind: 'auggie',
    name: 'Auggie',
    bins: ['auggie'],
    savedAs: ['@augmentcode/auggie'],
    launch: {
      type: 'custom',
      invocations: [{ kind: 'flag', flag: '--acp' }],
    },
  },
  {
    kind: 'hermes',
    name: 'Hermes',
    bins: ['hermes'],
    savedAs: ['hermes-acp'],
    launch: {
      type: 'custom',
      invocations: [{ kind: 'subcommand', name: 'acp' }],
    },
  },
  {
    kind: 'openclaw',
    name: 'OpenClaw',
    bins: ['openclaw'],
    launch: {
      type: 'custom',
      invocations: [{ kind: 'subcommand', name: 'acp' }],
    },
  },
]

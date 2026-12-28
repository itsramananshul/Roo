/**
 * @license
 * Copyright 2025 BrowserOS
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import type {
  AcpxMcpServerConfig,
  SessionAgentOptions,
} from '@roo/acpx-ai-provider'
import type { ChatAccessMode } from '@roo/shared/schemas/agent'
import type { BrowserContext } from '@roo/shared/schemas/browser-context'
import { accessModeSection } from '../../../agent/access-mode-rules'
import { getDataDir } from '../../data-dir'
import { expandHome } from '../../expand-home'
import type { AcpAgentDefinition } from '../agent-types'
import {
  ASKING_MODES,
  DANGEROUS_ALLOW_MODE_CANDIDATES,
  HOST_ACP_ADAPTER_CONFIG,
} from '../host-acp/config'
import {
  prepareAcpSpawnCommand,
  resolveAcpSpawnCommand,
} from '../host-acp/launcher'
import { deriveAcpSessionKey } from '../storage/acp-agent-store'
import {
  type ClaudeAskingSettings,
  claudeAskingSettings,
  personalClaudeFolder,
} from './claude-asking'
import { buildAcpMcpServers } from './mcp-servers'
import {
  isOpenCodeAgent,
  mcpToolCallBudgetMs,
  mcpToolTimeoutEnv,
  mergeMcpToolTimeoutEnv,
} from './mcp-tool-timeouts'
import { type OpenCodeAsking, openCodeAsking } from './opencode-asking'
import { acpWorkspaceDir, ROO_ACP_INSTRUCTIONS } from './roo-instructions'

export interface BuildAcpAgentPolicyInput {
  agent: AcpAgentDefinition
  conversationId: string
  serverPort: number
  browserToolLeaseToken: string
  readOnly: boolean
  /** Autonomy for this turn. Defaults to `full`. */
  accessMode?: ChatAccessMode
  /** A chat of an Incognito window: the agent may keep no transcript of it. */
  incognito?: boolean
  browserContext?: BrowserContext
  resourcesDir?: string | null
  rooDir?: string | null
}

export interface AcpAgentPolicy {
  adapter: string
  cwd: string
  sessionKey: string
  agentRegistryOverrides: Record<string, string | string[]>
  /** Start-up environment of the agent process. May hold keys: never log it. */
  agentProcessEnv?: Record<string, string>
  mcpServers: AcpxMcpServerConfig[]
  sessionOptions: SessionAgentOptions
  /**
   * Instructions to send with the first message of a session, for CLIs that
   * may ignore `sessionOptions.systemPrompt` (OpenCode does).
   */
  promptInstructions?: string
  fullAccessModeCandidates: readonly string[]
  /** Whether this turn may switch the CLI into its unattended mode. */
  fullAccess: boolean
  /** The CLI mode that asks before a change; unknown for a custom agent. */
  askingMode?: string
  /** What makes OpenCode ask, for each agent that may be OpenCode. */
  openCodeAsking?: OpenCodeAsking
  /** What makes Claude Code ask where a project allows (claude-asking.ts). */
  claudeSettings?: ClaudeAskingSettings
  /** False: Claude Code writes no transcript, so no session can be resumed. */
  claudeTranscript?: false
}

export async function buildAcpAgentPolicy(
  input: BuildAcpAgentPolicyInput,
): Promise<AcpAgentPolicy> {
  const accessMode = input.accessMode ?? 'full'
  // Every mode says when the agent may stop or ask (access-mode-rules.ts).
  const instructions = `${ROO_ACP_INSTRUCTIONS}\n${accessModeSection(accessMode)}\n`
  // One shared workspace for every conversation; holds the CLAUDE.md / AGENTS.md
  // copy of the instructions and is the default working directory. The runtime
  // materializes it once; here we only need its path.
  const rooDir = input.rooDir?.trim() || getDataDir()
  const workspace = acpWorkspaceDir(rooDir)
  const sessionKey = deriveAcpSessionKey(input.agent.id, input.conversationId)
  const mcpServers = buildAcpMcpServers({
    serverPort: input.serverPort,
    browserToolLeaseToken: input.browserToolLeaseToken,
    readOnly: input.readOnly,
    browserContext: input.browserContext,
    toolCallBudgetMs: mcpToolCallBudgetMs(input.agent),
  })
  const spawnEnv = buildSpawnEnvironment(input.agent, instructions, accessMode)
  // Custom agents get a per-agent registry id so two concurrent custom agents
  // with different commands never collide on a shared 'custom' key.
  const adapter =
    input.agent.type === 'custom'
      ? `custom:${input.agent.id}`
      : input.agent.type
  await prepareAcpSpawnCommand({ agentType: input.agent.type })
  const launcher = resolveAcpSpawnCommand({
    agentType: input.agent.type,
    customCommand:
      input.agent.type === 'custom'
        ? input.agent.customConfig?.command
        : undefined,
    rooDir: input.rooDir,
    resourcesDir: input.resourcesDir,
    spawnEnv,
  })

  const sessionOptions = buildSessionOptions(
    input.agent,
    instructions,
    accessMode,
  )
  const cwd = expandHome(input.agent.workingDirectory?.trim() || workspace)
  const claudeSettings =
    accessMode !== 'full' && input.agent.type === 'claude'
      ? await claudeAskingSettings(
          cwd,
          readsPersonalSettings(launcher.argv)
            ? personalClaudeFolder()
            : undefined,
        )
      : undefined
  return {
    adapter,
    cwd,
    sessionKey,
    agentRegistryOverrides: { [adapter]: launcher.argv },
    ...(launcher.env ? { agentProcessEnv: launcher.env } : {}),
    mcpServers,
    sessionOptions,
    ...(input.agent.type === 'custom'
      ? { promptInstructions: customInstructions(input.agent, accessMode) }
      : {}),
    fullAccessModeCandidates: resolveFullAccessModeCandidates(input.agent),
    fullAccess: accessMode === 'full',
    ...(accessMode !== 'full' && input.agent.type !== 'custom'
      ? { askingMode: ASKING_MODES[input.agent.type] }
      : {}),
    // A command can hide which program it starts, so any custom agent counts.
    ...(accessMode !== 'full' && input.agent.type === 'custom'
      ? {
          openCodeAsking: openCodeAsking({
            env: spawnEnv,
            rooDir,
            sessionKey,
            servers: mcpServers.slice(1).map(({ name }) => name),
            isOpenCode: isOpenCodeAgent(input.agent),
          }),
        }
      : {}),
    ...(claudeSettings ? { claudeSettings } : {}),
    ...(input.incognito && input.agent.type === 'claude'
      ? { claudeTranscript: false }
      : {}),
  }
}

/**
 * acpx keeps the user's own Claude Code settings out where it recognizes the
 * adapter in the command. On Windows Roo's launcher hides it, so they count.
 */
export function readsPersonalSettings(argv: readonly string[]): boolean {
  return (
    process.env.ACPX_CLAUDE_INCLUDE_USER_SETTINGS?.trim() === '1' ||
    !argv.some((word) => word.includes(HOST_ACP_ADAPTER_CONFIG.claude.acpBin))
  )
}

function resolveFullAccessModeCandidates(
  agent: AcpAgentDefinition,
): readonly string[] {
  if (agent.type === 'custom') return agent.customConfig?.fullAccessModes ?? []
  return DANGEROUS_ALLOW_MODE_CANDIDATES[agent.type]
}

function buildSessionOptions(
  agent: AcpAgentDefinition,
  instructions: string,
  accessMode: ChatAccessMode,
): SessionAgentOptions {
  if (agent.type === 'claude') {
    return {
      ...(agent.modelId ? { model: agent.modelId } : {}),
      systemPrompt: { append: instructions },
    }
  }

  if (agent.type === 'custom') {
    // Custom CLIs have no built-in channel for Roo instructions, so the
    // one rule that must reach them regardless of configuration is appended to
    // whatever the user already supplied.
    return {
      ...(agent.modelId ? { model: agent.modelId } : {}),
      systemPrompt: { append: customInstructions(agent, accessMode) },
    }
  }

  return {}
}

function customInstructions(
  agent: AcpAgentDefinition,
  accessMode: ChatAccessMode,
): string {
  return [agent.customConfig?.systemPromptAppend, accessModeSection(accessMode)]
    .filter(Boolean)
    .join('\n\n')
}

function buildSpawnEnvironment(
  agent: AcpAgentDefinition,
  instructions: string,
  accessMode: ChatAccessMode,
): Record<string, string> | undefined {
  // Lifts the CLI's own MCP tool-call limit where it has a supported channel
  // (Claude Code, OpenCode); see mcp-tool-timeouts.ts.
  const timeoutEnv = mcpToolTimeoutEnv(agent)

  if (agent.type === 'custom') {
    const env = mergeMcpToolTimeoutEnv(timeoutEnv, agent.customConfig?.env)
    return Object.keys(env).length > 0 ? env : undefined
  }

  if (agent.type === 'claude') return timeoutEnv

  if (agent.type !== 'codex') return undefined

  // acpx applies its snake_case record policy to SessionAgentOptions.env, so
  // uppercase process variables must stay at the process-launch boundary.
  return {
    CODEX_CONFIG: JSON.stringify(buildCodexConfig(agent, instructions)),
    // codex-acp 2.x skips an ACP MCP server whose name any Codex config layer
    // already defines. Roo's MCP integration writes `mcp_servers.roo`
    // into ~/.codex/config.toml, so without this the session would run Roo's
    // tools without the turn's lease, read-only flag and call budget.
    DISABLE_MCP_CONFIG_FILTERING: 'true',
    // Otherwise Codex starts in a mode of its own choice (ASKING_MODES).
    INITIAL_AGENT_MODE:
      accessMode === 'full' ? 'agent-full-access' : ASKING_MODES.codex,
  }
}

function buildCodexConfig(
  agent: AcpAgentDefinition,
  instructions: string,
): Record<string, unknown> {
  return {
    developer_instructions: instructions,
    ...(agent.modelId ? { model: agent.modelId } : {}),
    ...(agent.reasoningEffort
      ? { model_reasoning_effort: agent.reasoningEffort }
      : {}),
    plugins: {
      'browser@openai-bundled': { enabled: false },
      'chrome@openai-bundled': { enabled: false },
      'computer-use@openai-bundled': { enabled: false },
    },
  }
}

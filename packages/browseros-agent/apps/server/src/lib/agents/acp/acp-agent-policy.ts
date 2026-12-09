/**
 * @license
 * Copyright 2025 BrowserOS
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import type {
  AcpxMcpServerConfig,
  SessionAgentOptions,
} from '@browseros/acpx-ai-provider'
import type { ChatAccessMode } from '@browseros/shared/schemas/agent'
import type { BrowserContext } from '@browseros/shared/schemas/browser-context'
import { getBrowserosDir } from '../../browseros-dir'
import type { AcpAgentDefinition } from '../agent-types'
import { DANGEROUS_ALLOW_MODE_CANDIDATES } from '../host-acp/config'
import { resolveAcpSpawnCommand } from '../host-acp/launcher'
import { deriveAcpSessionKey } from '../storage/acp-agent-store'
import {
  acpWorkspaceDir,
  BROWSEROS_ACP_INSTRUCTIONS,
} from './browseros-instructions'
import { buildAcpMcpServers } from './mcp-servers'
import {
  mcpToolCallBudgetMs,
  mcpToolTimeoutEnv,
  mergeMcpToolTimeoutEnv,
} from './mcp-tool-timeouts'

export interface BuildAcpAgentPolicyInput {
  agent: AcpAgentDefinition
  conversationId: string
  serverPort: number
  browserToolLeaseToken: string
  readOnly: boolean
  /** Autonomy for this turn. Defaults to `full`. */
  accessMode?: ChatAccessMode
  browserContext?: BrowserContext
  resourcesDir?: string | null
  browserosDir?: string | null
}

export interface AcpAgentPolicy {
  adapter: string
  cwd: string
  sessionKey: string
  agentRegistryOverrides: Record<string, string | string[]>
  mcpServers: AcpxMcpServerConfig[]
  sessionOptions: SessionAgentOptions
  fullAccessModeCandidates: readonly string[]
  /** Whether this turn may switch the CLI into its unattended mode. */
  fullAccess: boolean
}

const MANUAL_MODE_INSTRUCTIONS = `## Manual mode

Act on the browser only when the current user message explicitly orders it: clicking, typing, submitting, navigating, opening or closing tabs, and filesystem writes. When the message only asks a question, asks for an opinion, or asks you to look at something, observe and report; do not change the page, files, or state. An explicit order may cover the steps needed to carry it out, but not a new goal you infer from the page.`

export async function buildAcpAgentPolicy(
  input: BuildAcpAgentPolicyInput,
): Promise<AcpAgentPolicy> {
  const accessMode = input.accessMode ?? 'full'
  const instructions =
    accessMode === 'manual'
      ? `${BROWSEROS_ACP_INSTRUCTIONS}\n${MANUAL_MODE_INSTRUCTIONS}\n`
      : BROWSEROS_ACP_INSTRUCTIONS
  // One shared workspace for every conversation; holds the CLAUDE.md / AGENTS.md
  // copy of the instructions and is the default working directory. The runtime
  // materializes it once; here we only need its path.
  const workspace = acpWorkspaceDir(
    input.browserosDir?.trim() || getBrowserosDir(),
  )
  // Custom agents get a per-agent registry id so two concurrent custom agents
  // with different commands never collide on a shared 'custom' key.
  const adapter =
    input.agent.type === 'custom'
      ? `custom:${input.agent.id}`
      : input.agent.type
  const launcher = resolveAcpSpawnCommand({
    agentType: input.agent.type,
    customCommand:
      input.agent.type === 'custom'
        ? input.agent.customConfig?.command
        : undefined,
    browserosDir: input.browserosDir,
    resourcesDir: input.resourcesDir,
    spawnEnv: buildSpawnEnvironment(input.agent, instructions, accessMode),
  })

  return {
    adapter,
    cwd: input.agent.workingDirectory?.trim() || workspace,
    sessionKey: deriveAcpSessionKey(input.agent.id, input.conversationId),
    agentRegistryOverrides: { [adapter]: launcher.argv },
    mcpServers: buildAcpMcpServers({
      serverPort: input.serverPort,
      browserToolLeaseToken: input.browserToolLeaseToken,
      readOnly: input.readOnly,
      browserContext: input.browserContext,
      toolCallBudgetMs: mcpToolCallBudgetMs(input.agent),
    }),
    sessionOptions: buildSessionOptions(input.agent, instructions, accessMode),
    fullAccessModeCandidates: resolveFullAccessModeCandidates(input.agent),
    fullAccess: accessMode === 'full',
  }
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
    // Custom CLIs have no built-in channel for BrowserOS instructions, so the
    // one rule that must reach them regardless of configuration is appended to
    // whatever the user already supplied.
    const append = [
      agent.customConfig?.systemPromptAppend,
      accessMode === 'manual' ? MANUAL_MODE_INSTRUCTIONS : undefined,
    ]
      .filter(Boolean)
      .join('\n\n')
    return {
      ...(agent.modelId ? { model: agent.modelId } : {}),
      ...(append ? { systemPrompt: { append } } : {}),
    }
  }

  return {}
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
    // already defines. Roo's MCP integration writes `mcp_servers.browseros`
    // into ~/.codex/config.toml, so without this the session would run Roo's
    // tools without the turn's lease, read-only flag and call budget.
    DISABLE_MCP_CONFIG_FILTERING: 'true',
    // Only full access starts the CLI unattended; the narrower modes leave
    // Codex in its own default mode.
    ...(accessMode === 'full'
      ? { INITIAL_AGENT_MODE: 'agent-full-access' }
      : {}),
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

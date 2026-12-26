/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { describe, expect, it } from 'bun:test'
import { buildAcpAgentPolicy } from '../../../../src/lib/agents/acp/acp-agent-policy'
import {
  isOpenCodeAgent,
  MAX_TIMER_DELAY_MS,
  mcpToolCallBudgetMs,
  mcpToolTimeoutEnv,
  mergeMcpToolTimeoutEnv,
} from '../../../../src/lib/agents/acp/mcp-tool-timeouts'
import type { AcpAgentDefinition } from '../../../../src/lib/agents/agent-types'
import { parseMcpCallBudgetMs } from '../../../../src/lib/mcp-call-budget'
import { useNoRealAgents } from './fixtures/no-real-agents'

useNoRealAgents()

function agent(
  type: AcpAgentDefinition['type'],
  patch: Partial<AcpAgentDefinition> = {},
): AcpAgentDefinition {
  return {
    id: `${type}-agent`,
    name: type,
    type,
    createdAt: 1,
    updatedAt: 1,
    ...patch,
  }
}

function custom(
  command: string,
  extra: Partial<NonNullable<AcpAgentDefinition['customConfig']>> = {},
): AcpAgentDefinition {
  return agent('custom', { customConfig: { command, ...extra } })
}

const OPENCODE_TIMEOUT = JSON.stringify({
  experimental: { mcp_timeout: MAX_TIMER_DELAY_MS },
})

async function policyFor(definition: AcpAgentDefinition) {
  return await buildAcpAgentPolicy({
    agent: definition,
    conversationId: 'conversation-1',
    serverPort: 9001,
    browserToolLeaseToken: 'lease-1',
    readOnly: false,
    // No bundled Bun: the launcher argv of a built-in agent carries spawn env
    // as `env K=V ...`.
    resourcesDir: null,
    rooDir: '/state/roo',
  })
}

function launchArgv(policy: Awaited<ReturnType<typeof policyFor>>): string[] {
  const argv = policy.agentRegistryOverrides[policy.adapter]
  if (!Array.isArray(argv)) throw new Error('expected argv')
  return argv
}

describe('mcpToolTimeoutEnv', () => {
  it('lifts Claude Code limits through its environment', () => {
    expect(mcpToolTimeoutEnv(agent('claude'))).toEqual({
      MCP_TOOL_TIMEOUT: '2147483647',
      CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT: '0',
    })
  })

  it('has no channel for Codex ACP servers', () => {
    expect(mcpToolTimeoutEnv(agent('codex'))).toEqual({})
  })

  it('sets the OpenCode MCP timeout through its config content', () => {
    expect(mcpToolTimeoutEnv(custom('opencode acp'))).toEqual({
      OPENCODE_CONFIG_CONTENT: OPENCODE_TIMEOUT,
    })
    expect(mcpToolTimeoutEnv(custom('gemini --acp'))).toEqual({})
  })
})

describe('isOpenCodeAgent', () => {
  it('recognises OpenCode by program or brand icon only', () => {
    expect(
      isOpenCodeAgent(custom('/Users/me/.opencode/bin/opencode acp')),
    ).toBe(true)
    expect(isOpenCodeAgent(custom('C:\\tools\\opencode.exe acp'))).toBe(true)
    expect(
      isOpenCodeAgent(custom('my-wrapper acp', { icon: 'opencode' })),
    ).toBe(true)
    expect(isOpenCodeAgent(custom('node opencode-like.js'))).toBe(false)
    for (const command of [
      'npx -y opencode-ai@latest acp',
      'env A=b opencode acp',
      'pnpm dlx opencode-ai acp',
      'cmd /c opencode acp',
      'sh -c "exec opencode acp"',
    ]) {
      expect(isOpenCodeAgent(custom(command))).toBe(true)
    }
    for (const command of [
      'bash -lc "cd x && opencode acp"',
      'npx --registry https://npm.example opencode-ai acp',
      'npx -p opencode-ai opencode acp',
      'nice -n 10 opencode acp',
      'sudo -u me nice opencode acp',
      'pwsh -NoProfile -c "& opencode acp"',
      'cmd /c "cd C:\\\\x && opencode acp"',
      'wsl -d Ubuntu -- opencode acp',
      'sh -c "opencode acp | tee log.txt"',
      'opencode2 acp',
    ]) {
      expect([command, isOpenCodeAgent(custom(command))]).toEqual([
        command,
        true,
      ])
    }
    for (const command of [
      'npx other-agent opencode',
      'npx -p opencode-ai other-agent',
      'sudo -u opencode goose acp',
      'bash -c "opencode --version; goose acp"',
      'bash -c "echo \'"',
      './opencode.sh acp',
      'goose --with opencode',
    ]) {
      expect([command, isOpenCodeAgent(custom(command))]).toEqual([
        command,
        false,
      ])
    }
    expect(isOpenCodeAgent(custom('"unterminated'))).toBe(false)
    expect(isOpenCodeAgent(agent('codex'))).toBe(false)
  })
})

describe('mergeMcpToolTimeoutEnv', () => {
  const ours = { OPENCODE_CONFIG_CONTENT: OPENCODE_TIMEOUT }

  it('keeps the user env and adds ours beside it', () => {
    expect(mergeMcpToolTimeoutEnv(ours, { KEY: 'v' })).toEqual({
      ...ours,
      KEY: 'v',
    })
    expect(mergeMcpToolTimeoutEnv({}, undefined)).toEqual({})
  })

  it('adds mcp_timeout into the user config content without replacing it', () => {
    const merged = mergeMcpToolTimeoutEnv(ours, {
      OPENCODE_CONFIG_CONTENT: JSON.stringify({
        model: 'x/y',
        experimental: { other: true },
      }),
    })
    expect(JSON.parse(merged.OPENCODE_CONFIG_CONTENT ?? '')).toEqual({
      model: 'x/y',
      experimental: { other: true, mcp_timeout: MAX_TIMER_DELAY_MS },
    })
  })

  it('leaves a user-chosen mcp_timeout or non-JSON content alone', () => {
    const chosen = JSON.stringify({ experimental: { mcp_timeout: 5_000 } })
    expect(
      mergeMcpToolTimeoutEnv(ours, { OPENCODE_CONFIG_CONTENT: chosen })
        .OPENCODE_CONFIG_CONTENT,
    ).toBe(chosen)
    expect(
      mergeMcpToolTimeoutEnv(ours, { OPENCODE_CONFIG_CONTENT: '{ // jsonc' })
        .OPENCODE_CONFIG_CONTENT,
    ).toBe('{ // jsonc')
  })
})

describe('mcpToolCallBudgetMs', () => {
  it('stops short of each fixed ceiling', () => {
    expect(mcpToolCallBudgetMs(agent('codex'))).toBe(270_000)
    expect(mcpToolCallBudgetMs(agent('claude'))).toBe(2_147_453_647)
    expect(mcpToolCallBudgetMs(custom('opencode acp'))).toBe(43_170_000)
    // Agents Roo can't configure keep the MCP SDK's 60 s default.
    expect(mcpToolCallBudgetMs(custom('gemini --acp'))).toBe(45_000)
  })
})

describe('parseMcpCallBudgetMs', () => {
  it('accepts only positive integers', () => {
    expect(parseMcpCallBudgetMs('270000')).toBe(270_000)
    for (const bad of [null, undefined, '', '0', '-5', '1.5', 'abc', '1e9']) {
      expect(parseMcpCallBudgetMs(bad)).toBeUndefined()
    }
  })
})

describe('buildAcpAgentPolicy timeouts', () => {
  it('launches Claude Code with the timeout env and a budgeted MCP URL', async () => {
    const policy = await policyFor(agent('claude'))
    const argv = launchArgv(policy)
    expect(argv).toContain('MCP_TOOL_TIMEOUT=2147483647')
    expect(argv).toContain('CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT=0')
    expect(policy.mcpServers[0]).toMatchObject({
      name: 'roo',
      url: 'http://127.0.0.1:9001/mcp?call_budget_ms=2147453647',
    })
  })

  it('gives Codex a budget below its 300 s default and keeps CODEX_CONFIG', async () => {
    const policy = await policyFor(agent('codex'))
    const argv = launchArgv(policy)
    expect(argv.some((arg) => arg.startsWith('CODEX_CONFIG='))).toBe(true)
    expect(argv.some((arg) => arg.startsWith('MCP_TOOL_TIMEOUT='))).toBe(false)
    expect(policy.mcpServers[0]).toMatchObject({
      url: 'http://127.0.0.1:9001/mcp?call_budget_ms=270000',
    })
  })

  it('passes OpenCode its config content beside the user env', async () => {
    const policy = await policyFor(
      custom('opencode acp', { env: { MY_KEY: 'v' } }),
    )
    // Not the whole env: the login shell's PATH may be in it too.
    expect(policy.agentProcessEnv).toMatchObject({
      OPENCODE_CONFIG_CONTENT: OPENCODE_TIMEOUT,
      MY_KEY: 'v',
    })
    expect(policy.mcpServers[0]).toMatchObject({
      url: 'http://127.0.0.1:9001/mcp?call_budget_ms=43170000',
    })
  })

  it('leaves other custom agents launch alone but budgets their calls', async () => {
    const policy = await policyFor(custom('gemini --acp'))
    expect(
      JSON.stringify([launchArgv(policy), policy.agentProcessEnv ?? {}]),
    ).not.toContain('OPENCODE_CONFIG_CONTENT')
    // Long tools hand back before the client's 60 s default ceiling.
    expect(policy.mcpServers[0]?.url).toStartWith('http://127.0.0.1:9001/mcp')
    expect(policy.mcpServers[0]?.url).toContain('45000')
  })
})

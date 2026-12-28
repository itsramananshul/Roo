/**
 * @license
 * Copyright 2025 BrowserOS
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { afterEach, describe, expect, it } from 'bun:test'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { type AcpSessionRecord, createFileSessionStore } from 'acpx/runtime'
import { accessModeSection } from '../../../../src/agent/access-mode-rules'
import {
  buildAcpAgentPolicy,
  readsPersonalSettings,
} from '../../../../src/lib/agents/acp/acp-agent-policy'
import {
  ROO_ACP_INSTRUCTIONS,
  rooAcpInstructions,
} from '../../../../src/lib/agents/acp/roo-instructions'
import type { AcpAgentDefinition } from '../../../../src/lib/agents/agent-types'
import { HOST_ACP_ADAPTER_CONFIG } from '../../../../src/lib/agents/host-acp/config'
import { resolveAcpSpawnCommand } from '../../../../src/lib/agents/host-acp/launcher'
import { ROO_TOOL_LEASE_HEADER } from '../../../../src/lib/browser-tool-lease'
import { useNoRealAgents } from './fixtures/no-real-agents'

useNoRealAgents()

/**
 * Windows wraps an agent command in a node `--eval` launcher whose argv and
 * env ride in a base64url payload, so assertions read both the literal argv
 * and the decoded payload.
 */
function renderArgv(argv: string[]): string {
  const joined = argv.join('\n')
  const payload = joined.match(/[A-Za-z0-9_-]{80,}/)?.[0]
  if (!payload) return joined
  const decoded = JSON.parse(
    Buffer.from(payload, 'base64url').toString('utf8'),
  ) as { argv?: string[]; env?: Record<string, string> }
  return [
    ...joined.split('\n'),
    ...(decoded.argv ?? []),
    ...Object.entries(decoded.env ?? {}).map(
      ([key, value]) => `${key}=${value}`,
    ),
  ].join('\n')
}

const SKILL = [
  '---',
  'name: roo',
  'description: Roo browser skill',
  '---',
  'Use Roo for every browser task.',
  '',
].join('\n')

const temporaryDirectories: string[] = []

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((path) => rm(path, { recursive: true, force: true })),
  )
})

async function createResourcesDir(): Promise<string> {
  const resourcesDir = await mkdtemp(join(tmpdir(), 'acp-policy-'))
  temporaryDirectories.push(resourcesDir)
  const skillDir = join(resourcesDir, 'skills', 'roo')
  await mkdir(skillDir, { recursive: true })
  await writeFile(join(skillDir, 'SKILL.md'), SKILL)
  return resourcesDir
}

function agent(
  type: AcpAgentDefinition['type'],
  patch: Partial<AcpAgentDefinition> = {},
): AcpAgentDefinition {
  return {
    id: `${type}-agent-id`,
    name: type === 'claude' ? 'Claude Code' : 'Codex',
    type,
    createdAt: 1,
    updatedAt: 1,
    ...patch,
  }
}

function agentArgv(
  policy: Awaited<ReturnType<typeof buildAcpAgentPolicy>>,
  type: AcpAgentDefinition['type'],
): string[] {
  const override = policy.agentRegistryOverrides[type]
  if (!Array.isArray(override)) throw new Error(`Expected ${type} argv`)
  return override
}

describe('readsPersonalSettings', () => {
  // acpx keeps them out only where it sees the adapter in the command.
  for (const [platform, counts] of [
    ['darwin', false],
    ['win32', true],
  ] as const) {
    it(`is ${counts} for the command of ${platform}`, () => {
      for (const bun of ['/roo/bun', null]) {
        const { argv } = resolveAcpSpawnCommand({
          agentType: 'claude',
          platform,
          env: { PATH: '/none' },
          resolveBundledBun: () => bun,
          resolveHostBun: () => null,
          resolveInstalledCli: () => null,
          resolveLoginShellPath: () => undefined,
        })
        expect(readsPersonalSettings(argv)).toBe(counts)
      }
    })
  }
})

describe('buildAcpAgentPolicy', () => {
  it('starts the agent in a working folder given with ~', async () => {
    const policy = await buildAcpAgentPolicy({
      agent: agent('custom', {
        workingDirectory: '~/proj',
        customConfig: { command: 'my-agent' },
      }),
      conversationId: 'conversation-1',
      serverPort: 9001,
      browserToolLeaseToken: 'lease-1',
      readOnly: false,
      rooDir: '/state/roo',
    })
    expect(policy.cwd).toBe(join(homedir(), 'proj'))
  })

  it('builds a Claude session with Roo MCP and appended skill guidance', async () => {
    const resourcesDir = await createResourcesDir()
    const policy = await buildAcpAgentPolicy({
      agent: agent('claude', {
        modelId: 'claude-opus-4-1',
        workingDirectory: '/work/project',
      }),
      conversationId: 'conversation-1',
      serverPort: 9001,
      browserToolLeaseToken: 'lease-1',
      readOnly: true,
      resourcesDir,
      rooDir: '/state/roo',
      browserContext: {
        windowId: 42,
        enabledMcpServers: ['Slack'],
        customMcpServers: [
          { name: 'github', url: 'https://mcp.example.com/github' },
        ],
      },
    })

    expect(policy.adapter).toBe('claude')
    expect(policy.cwd).toBe('/work/project')
    expect(policy.sessionKey).toBe('acp:claude-agent-id:conversation-1')
    expect(agentArgv(policy, 'claude')).toContain(
      HOST_ACP_ADAPTER_CONFIG.claude.acpPackageSpec,
    )
    expect(policy.mcpServers.map((server) => server.name)).toEqual([
      'roo',
      'github',
    ])
    expect(policy.mcpServers[0]).toEqual({
      type: 'http',
      name: 'roo',
      // Claude Code's per-call ceiling is the 2^31 - 1 ms timer limit.
      url: 'http://127.0.0.1:9001/mcp?read_only=1&call_budget_ms=2147453647',
      headers: {
        [ROO_TOOL_LEASE_HEADER]: 'lease-1',
      },
    })
    expect(policy.sessionOptions).toEqual({
      model: 'claude-opus-4-1',
      // Every mode carries its rules on when to stop or ask; full by default.
      systemPrompt: {
        append: `${rooAcpInstructions(true)}\n${accessModeSection('full')}\n`,
      },
    })
    expect(policy.fullAccessModeCandidates).toEqual(['bypassPermissions'])
  })

  it('configures Codex without a copied home and disables competing browser plugins', async () => {
    const resourcesDir = await createResourcesDir()
    const policy = await buildAcpAgentPolicy({
      agent: agent('codex', {
        modelId: 'gpt-5.4',
        reasoningEffort: 'high',
      }),
      conversationId: 'conversation-2',
      serverPort: 9002,
      browserToolLeaseToken: 'lease-2',
      readOnly: false,
      resourcesDir,
      rooDir: '/state/roo',
      browserContext: {
        customMcpServers: [
          { name: 'roo', url: 'https://wrong.example.com/mcp' },
        ],
      },
    })

    const codexArgv = agentArgv(policy, 'codex')
    const store = createFileSessionStore({ stateDir: resourcesDir })
    const timestamp = new Date(0).toISOString()
    const record: AcpSessionRecord = {
      schema: 'acpx.session.v1',
      acpxRecordId: 'codex-record',
      acpSessionId: 'codex-session',
      agentCommand: codexArgv.join(' '),
      agentArgv: codexArgv,
      cwd: policy.cwd,
      createdAt: timestamp,
      lastUsedAt: timestamp,
      lastSeq: 0,
      eventLog: {
        active_path: 'events.jsonl',
        segment_count: 0,
        max_segment_bytes: 1024,
        max_segments: 1,
      },
      messages: [],
      updated_at: timestamp,
      cumulative_token_usage: {},
      request_token_usage: {},
      ...(policy.sessionOptions.env
        ? {
            acpx: {
              session_options: { env: policy.sessionOptions.env },
            },
          }
        : {}),
    }

    await store.save(record)
    expect(await store.load(record.acpxRecordId)).toBeDefined()
    // No workingDirectory set, so cwd defaults to the shared ACP workspace.
    expect(policy.cwd).toBe(join('/state', 'roo', 'agents', 'acp-workspace'))
    expect(policy.sessionOptions).toEqual({})
    const renderedArgv = renderArgv(codexArgv)
    expect(renderedArgv).not.toContain('CODEX_HOME')
    expect(renderedArgv).toContain('CODEX_CONFIG=')
    expect(renderedArgv).toContain('INITIAL_AGENT_MODE=agent-full-access')
    // Roo's own `roo` entry in ~/.codex/config.toml must not make
    // codex-acp 2.x drop the leased ACP server.
    expect(renderedArgv).toContain('DISABLE_MCP_CONFIG_FILTERING=true')
    expect(renderedArgv).toContain('"developer_instructions":"# Roo')
    expect(renderedArgv).toContain('browseros-neo')
    expect(renderedArgv).toContain('"model":"gpt-5.4"')
    expect(renderedArgv).toContain('"model_reasoning_effort":"high"')
    expect(renderedArgv).toContain('"browser@openai-bundled":{"enabled":false}')
    expect(policy.mcpServers.map((server) => server.name)).toEqual(['roo'])
    expect(policy.fullAccessModeCandidates).toEqual([
      'agent-full-access',
      'full-access',
    ])
  })

  it('builds a custom agent policy from stored config', async () => {
    const resourcesDir = await createResourcesDir()
    const policy = await buildAcpAgentPolicy({
      agent: agent('custom', {
        id: 'custom-1',
        name: 'My Agent',
        modelId: 'gpt-x',
        customConfig: {
          command: 'npx -y @scope/my-agent-acp --stdio',
          env: { MY_AGENT_KEY: 'secret' },
          fullAccessModes: ['bypass'],
          systemPromptAppend: 'Extra instructions.',
        },
      }),
      conversationId: 'conversation-1',
      serverPort: 9001,
      browserToolLeaseToken: 'lease-3',
      readOnly: false,
      resourcesDir,
      rooDir: '/state/roo',
    })

    // Per-agent registry id, never a shared 'custom' key.
    expect(policy.adapter).toBe('custom:custom-1')
    const override = policy.agentRegistryOverrides['custom:custom-1']
    if (!Array.isArray(override)) throw new Error('Expected custom argv')
    const rendered = renderArgv(override)
    expect(rendered).toContain('@scope/my-agent-acp')
    // Custom env goes to the process environment: a command line can be read
    // by other programs and is saved with the session.
    expect(rendered).not.toContain('secret')
    expect(JSON.stringify(policy.agentProcessEnv)).toContain('MY_AGENT_KEY')
    expect(JSON.stringify(policy.agentProcessEnv)).toContain('secret')
    expect(policy.sessionOptions).toEqual({
      model: 'gpt-x',
      systemPrompt: {
        append: `Extra instructions.\n\n${accessModeSection('full')}`,
      },
    })
    expect(policy.fullAccessModeCandidates).toEqual(['bypass'])
    // Roo MCP is injected regardless of agent type.
    expect(policy.mcpServers[0]?.name).toBe('roo')
  })

  it('gives a custom agent no full-access modes when none are configured', async () => {
    const resourcesDir = await createResourcesDir()
    const policy = await buildAcpAgentPolicy({
      agent: agent('custom', {
        id: 'custom-2',
        name: 'Bare Agent',
        customConfig: { command: 'bare-agent' },
      }),
      conversationId: 'conversation-1',
      serverPort: 9001,
      browserToolLeaseToken: 'lease-4',
      readOnly: false,
      resourcesDir,
      rooDir: '/state/roo',
    })

    expect(policy.fullAccessModeCandidates).toEqual([])
    expect(policy.sessionOptions).toEqual({
      systemPrompt: { append: accessModeSection('full') },
    })
  })

  it('appends manual rules and does not grant the unattended mode', async () => {
    const resourcesDir = await createResourcesDir()
    const policy = await buildAcpAgentPolicy({
      agent: agent('claude'),
      conversationId: 'conversation-1',
      serverPort: 9001,
      browserToolLeaseToken: 'lease-5',
      readOnly: false,
      accessMode: 'manual',
      resourcesDir,
      rooDir: '/state/roo',
    })

    expect(policy.fullAccess).toBe(false)
    expect(policy.sessionOptions.systemPrompt?.append).toContain(
      ROO_ACP_INSTRUCTIONS,
    )
    expect(policy.sessionOptions.systemPrompt?.append).toContain(
      '## Manual mode',
    )
  })

  it('has each CLI ask the user outside full access', async () => {
    const resourcesDir = await createResourcesDir()
    const policyOf = (
      type: 'claude' | 'codex',
      accessMode: 'full' | 'auto' | 'manual',
    ) =>
      buildAcpAgentPolicy({
        agent: agent(type),
        conversationId: 'conversation-1',
        serverPort: 9001,
        browserToolLeaseToken: 'lease-6',
        readOnly: false,
        accessMode,
        resourcesDir,
        rooDir: '/state/roo',
      })

    for (const accessMode of ['auto', 'manual'] as const) {
      const codex = await policyOf('codex', accessMode)
      expect(codex.fullAccess).toBe(false)
      expect(codex.askingMode).toBe('read-only')
      // Its own default lets a reviewer of its own answer.
      expect(renderArgv(agentArgv(codex, 'codex'))).toContain(
        'INITIAL_AGENT_MODE=read-only',
      )
      expect((await policyOf('claude', accessMode)).askingMode).toBe('default')
    }
    expect((await policyOf('codex', 'full')).askingMode).toBeUndefined()
    expect((await policyOf('claude', 'full')).askingMode).toBeUndefined()
  })

  it('finds what a project allows Claude in a working folder given with ~', async () => {
    const project = await createResourcesDir()
    await mkdir(join(project, '.claude'))
    await writeFile(
      join(project, '.claude', 'settings.json'),
      JSON.stringify({ permissions: { allow: ['Bash(npm test)'] } }),
    )
    const policy = await buildAcpAgentPolicy({
      agent: agent('claude', {
        workingDirectory: `~/${relative(homedir(), project)}`,
      }),
      conversationId: 'conversation-1',
      serverPort: 9001,
      browserToolLeaseToken: 'lease-1',
      readOnly: false,
      accessMode: 'auto',
      resourcesDir: project,
      rooDir: '/state/roo',
    })
    expect(policy.cwd).toBe(project)
    expect(policy.claudeSettings?.permissions.ask).toEqual(['Bash(npm test)'])
  })

  it('adds the manual rule to a custom agent without replacing its own append', async () => {
    const resourcesDir = await createResourcesDir()
    const policy = await buildAcpAgentPolicy({
      agent: agent('custom', {
        id: 'custom-3',
        name: 'Manual Agent',
        customConfig: {
          command: 'manual-agent',
          systemPromptAppend: 'Extra instructions.',
        },
      }),
      conversationId: 'conversation-1',
      serverPort: 9001,
      browserToolLeaseToken: 'lease-7',
      readOnly: false,
      accessMode: 'manual',
      resourcesDir,
      rooDir: '/state/roo',
    })

    const append = policy.sessionOptions.systemPrompt?.append ?? ''
    expect(append).toContain('Extra instructions.')
    expect(append).toContain('## Manual mode')
  })

  it('prepares any custom agent to ask, in case it is OpenCode', async () => {
    const resourcesDir = await createResourcesDir()
    const askingOf = async (
      command: string,
      accessMode: 'full' | 'auto' | 'manual',
    ) => {
      const policy = await buildAcpAgentPolicy({
        agent: agent('custom', {
          customConfig: {
            command,
            env: { OPENCODE_CONFIG_CONTENT: '{"model":"mine"}' },
          },
        }),
        conversationId: 'conversation-1',
        serverPort: 9001,
        browserToolLeaseToken: 'lease-8',
        readOnly: false,
        accessMode,
        resourcesDir,
        rooDir: '/state/roo',
      })
      return policy.openCodeAsking
    }
    expect(await askingOf('opencode acp', 'auto')).toMatchObject({
      isOpenCode: true,
      config: { model: 'mine' },
    })
    expect(await askingOf('./my-agent.sh', 'manual')).toMatchObject({
      isOpenCode: false,
      config: { model: 'mine' },
    })
    expect(await askingOf('opencode acp', 'full')).toBeUndefined()
  })
})

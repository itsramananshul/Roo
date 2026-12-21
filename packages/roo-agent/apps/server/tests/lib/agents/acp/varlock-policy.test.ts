/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { afterEach, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { probeAcpAgent } from '../../../../src/api/services/acpx-probe/probeAgent'
import { buildAcpAgentPolicy } from '../../../../src/lib/agents/acp/acp-agent-policy'
import {
  AcpAgentPreparationError,
  AcpAgentRuntime,
} from '../../../../src/lib/agents/acp/acp-agent-runtime'
import type { AcpAgentDefinition } from '../../../../src/lib/agents/agent-types'
import {
  AcpAgentSetupError,
  VARLOCK_LOCKED_MESSAGE,
} from '../../../../src/lib/agents/host-acp/varlock'

const roots: string[] = []

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true })
  }
})

function fixture(): { home: string; rooDir: string } {
  const root = mkdtempSync(join(tmpdir(), 'roo-varlock-policy-'))
  roots.push(root)
  const home = join(root, 'home')
  const rooDir = join(root, 'roo')
  mkdirSync(rooDir, { recursive: true })
  mkdirSync(join(home, '.config/varlock/global'), { recursive: true })
  writeFileSync(
    join(home, '.config/varlock/global/.env.schema'),
    'LITELLM_API_KEY=\n',
  )
  mkdirSync(join(home, '.codex'), { recursive: true })
  writeFileSync(
    join(home, '.codex/config.toml'),
    [
      '[model_providers.litellm]',
      'name = "LiteLLM"',
      'base_url = "https://ai.anshullabs.com/v1"',
      'env_key = "LITELLM_API_KEY"',
      'wire_api = "responses"',
      '',
    ].join('\n'),
  )
  return { home, rooDir }
}

function codexAgent(): AcpAgentDefinition {
  const codexConfig = JSON.stringify({
    model: 'explabs/deepseek-v4.1-flash',
    model_provider: 'litellm',
  })
  return {
    id: 'codex-custom-id',
    name: 'Codex (LiteLLM)',
    type: 'custom',
    modelId: 'explabs/deepseek-v4.1-flash',
    customConfig: {
      command: 'npx -y @agentclientprotocol/codex-acp@^2.13.0',
      env: { CODEX_CONFIG: codexConfig },
      icon: 'codex',
    },
    createdAt: 1,
    updatedAt: 1,
  }
}

function varlockOptions(home: string, unlocked: boolean) {
  return {
    env: { PATH: '/usr/bin:/bin' },
    home,
    platform: process.platform,
    resolveLoginShellPath: () => undefined,
    resolveVarlockBinary: () => '/opt/varlock/bin/varlock',
    resolveVarlockSession: () => (unlocked ? 'sess-1' : null),
    resolveVarlockProvidedKeys: () => new Set(['LITELLM_API_KEY']),
  }
}

describe('ACP policy varlock integration', () => {
  it('spawns Codex through the varlock proxy when varlock is unlocked', async () => {
    const { home, rooDir } = fixture()
    const policy = await buildAcpAgentPolicy({
      agent: codexAgent(),
      conversationId: 'conversation-1',
      serverPort: 9001,
      browserToolLeaseToken: 'lease-1',
      readOnly: false,
      rooDir,
      varlock: varlockOptions(home, true),
    })
    const override = policy.agentRegistryOverrides['custom:codex-custom-id']
    if (!Array.isArray(override)) throw new Error('Expected custom argv')
    expect(override.slice(0, 7)).toEqual([
      '/opt/varlock/bin/varlock',
      'proxy',
      'run',
      '--session',
      'sess-1',
      '--',
      'env',
    ])
    expect(override.join('\n')).toContain('"model_provider":"litellm"')
  })

  it('surfaces the varlock unlock hint instead of a generic preparation error', async () => {
    const { home, rooDir } = fixture()
    try {
      await buildAcpAgentPolicy({
        agent: codexAgent(),
        conversationId: 'conversation-1',
        serverPort: 9001,
        browserToolLeaseToken: 'lease-1',
        readOnly: false,
        rooDir,
        varlock: varlockOptions(home, false),
      })
      throw new Error('expected a setup error')
    } catch (error) {
      expect(error).toBeInstanceOf(AcpAgentSetupError)
      expect((error as Error).message).toBe(VARLOCK_LOCKED_MESSAGE)
    }
  })

  it('reports a locked varlock from the ACP probe without spawning', async () => {
    const { home } = fixture()
    const agent = codexAgent()
    const result = await probeAcpAgent({
      type: 'custom',
      command: agent.customConfig?.command,
      env: agent.customConfig?.env,
      varlock: varlockOptions(home, false),
    })
    expect(result.error).toEqual({
      code: 'varlock_locked',
      message: VARLOCK_LOCKED_MESSAGE,
    })
  })
  it('keeps the locked-varlock message on the chat preparation error', async () => {
    const { home, rooDir } = fixture()
    const runtime = new AcpAgentRuntime({
      serverPort: 9001,
      rooDir,
      stateDir: join(rooDir, 'state'),
      varlock: varlockOptions(home, false),
    })
    try {
      await runtime.stream({
        agent: codexAgent(),
        conversationId: 'conversation-1',
        browserToolLeaseToken: 'lease-1',
        readOnly: false,
        messages: [
          {
            id: 'user-1',
            role: 'user',
            parts: [{ type: 'text', text: 'hello' }],
          },
        ],
      })
      throw new Error('expected a preparation error')
    } catch (error) {
      expect(error).toBeInstanceOf(AcpAgentPreparationError)
      expect((error as Error).message).toBe(VARLOCK_LOCKED_MESSAGE)
    } finally {
      await runtime.closeAllForAgent('codex-custom-id')
    }
  })
})

/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { afterEach, describe, expect, it } from 'bun:test'
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type { AcpAgentDefinition } from '../../../../src/lib/agents/agent-types'
import {
  AcpAgentSetupError,
  applyVarlockSpawn,
  CODEX_SIGNED_OUT_MESSAGE,
  OPENCODE_SIGNED_OUT_MESSAGE,
  VARLOCK_LOCKED_MESSAGE,
  type VarlockSpawnInput,
} from '../../../../src/lib/agents/host-acp/varlock'

const roots: string[] = []

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true })
  }
})

function tempHome(): string {
  const root = mkdtempSync(join(tmpdir(), 'roo-varlock-'))
  roots.push(root)
  return root
}

function write(path: string, content: string, mode = 0o644): void {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, content, { mode })
  chmodSync(path, mode)
}

function addVarlock(home: string): void {
  write(
    join(home, '.config/varlock/global/.env.schema'),
    '# @proxy(domain="ai.anshullabs.com")\nLITELLM_API_KEY=\n',
  )
  write(
    join(home, '.config/varlock/shims/opencode'),
    '#!/bin/sh\nexit 0\n',
    0o755,
  )
}

function writeOpenCodeConfig(home: string, apiKey: string): void {
  write(
    join(home, '.config/opencode/opencode.json'),
    JSON.stringify({
      $schema: 'https://opencode.ai/config.json',
      providers: {
        litellm: {
          name: 'LiteLLM',
          settings: {
            baseURL: 'https://ai.anshullabs.com/v1',
            apiKey,
          },
        },
      },
    }),
  )
}

function writeCodexConfig(home: string, defaultProvider?: string): void {
  write(
    join(home, '.codex/config.toml'),
    [
      ...(defaultProvider ? [`model_provider = "${defaultProvider}"`] : []),
      '[model_providers.litellm]',
      'name = "LiteLLM (ai.anshullabs.com)"',
      'base_url = "https://ai.anshullabs.com/v1"',
      'env_key = "LITELLM_API_KEY"',
      'wire_api = "responses"',
      '',
    ].join('\n'),
  )
}

function withVarlock(
  home: string,
  unlocked: boolean,
  extra: Partial<VarlockSpawnInput> = {},
): VarlockSpawnInput {
  return {
    agentType: 'custom',
    argv: [],
    env: { PATH: '/usr/bin:/bin' },
    home,
    platform: 'darwin',
    resolveLoginShellPath: () => undefined,
    resolveVarlockBinary: () => '/opt/varlock/bin/varlock',
    resolveVarlockSession: () => (unlocked ? 'sess-1' : null),
    resolveVarlockProvidedKeys: () => new Set(['LITELLM_API_KEY']),
    ...extra,
  }
}

function withoutVarlock(
  home: string,
  env: NodeJS.ProcessEnv,
  extra: Partial<VarlockSpawnInput> = {},
): VarlockSpawnInput {
  return {
    agentType: 'custom',
    argv: [],
    env,
    home,
    platform: 'darwin',
    resolveLoginShellPath: () => undefined,
    resolveVarlockBinary: () => null,
    resolveVarlockSession: () => null,
    ...extra,
  }
}

function opencodeAgent(
  command: string,
): Pick<AcpAgentDefinition, 'type' | 'customConfig'> {
  return {
    type: 'custom',
    customConfig: { command, icon: 'opencode' },
  }
}

function codexCustomAgent(
  command: string,
): Pick<AcpAgentDefinition, 'type' | 'customConfig'> {
  return {
    type: 'custom',
    customConfig: { command, icon: 'codex' },
  }
}

describe('applyVarlockSpawn — varlock present and unlocked', () => {
  it('prefers the agent shim for an unlocked OpenCode spawn', () => {
    const home = tempHome()
    addVarlock(home)
    writeOpenCodeConfig(home, '{env:LITELLM_API_KEY}')
    const command = join(home, '.opencode/bin/opencode')
    const argv = ['env', 'OPENCODE_CONFIG_CONTENT={}', command, 'acp']
    const result = applyVarlockSpawn(
      withVarlock(home, true, {
        agent: opencodeAgent(`${command} acp`),
        customCommand: `${command} acp`,
        argv,
        customEnv: { OPENCODE_CONFIG_CONTENT: '{}' },
      }),
    )

    expect(result.via).toBe('shim')
    expect(result.argv).toEqual([
      'env',
      'OPENCODE_CONFIG_CONTENT={}',
      join(home, '.config/varlock/shims/opencode'),
      'acp',
    ])
  })

  it('runs Codex through varlock proxy using the provider already in ~/.codex/config.toml', () => {
    const home = tempHome()
    addVarlock(home)
    writeCodexConfig(home)
    const command = 'npx -y @agentclientprotocol/codex-acp@^2.13.0'
    const codexConfig = JSON.stringify({
      model: 'explabs/deepseek-v4.1-flash',
      model_provider: 'litellm',
      approval_policy: 'never',
    })
    const argv = [
      'env',
      `CODEX_CONFIG=${codexConfig}`,
      'npx',
      '-y',
      '@agentclientprotocol/codex-acp@^2.13.0',
    ]
    const result = applyVarlockSpawn(
      withVarlock(home, true, {
        agent: codexCustomAgent(command),
        customCommand: command,
        argv,
        customEnv: { CODEX_CONFIG: codexConfig },
      }),
    )

    expect(result.via).toBe('varlock-proxy')
    expect(result.argv).toEqual([
      '/opt/varlock/bin/varlock',
      'proxy',
      'run',
      '--session',
      'sess-1',
      '--',
      ...argv,
    ])
    // The configured provider is preserved; no key is copied into argv.
    expect(result.argv.join('\n')).toContain('"model_provider":"litellm"')
    expect(result.argv.join('\n')).not.toContain('LITELLM_API_KEY')
  })

  it('wraps a built-in Codex spawn when its configured provider needs varlock', () => {
    const home = tempHome()
    addVarlock(home)
    writeCodexConfig(home, 'litellm')
    const argv = [
      'env',
      'CODEX_CONFIG={"developer_instructions":"..."}',
      'bun',
      'x',
      '--package',
      '@agentclientprotocol/codex-acp@^2.13.0',
      'codex-acp',
    ]
    const result = applyVarlockSpawn(
      withVarlock(home, true, {
        agentType: 'codex',
        argv,
        customEnv: {
          CODEX_CONFIG: '{"developer_instructions":"..."}',
        },
      }),
    )

    expect(result.via).toBe('varlock-proxy')
    expect(result.argv.slice(0, 7)).toEqual([
      '/opt/varlock/bin/varlock',
      'proxy',
      'run',
      '--session',
      'sess-1',
      '--',
      'env',
    ])
  })
})

describe('applyVarlockSpawn — varlock present but locked', () => {
  it('reports how to unlock varlock for a Codex provider whose env_key is not in the environment', () => {
    const home = tempHome()
    addVarlock(home)
    writeCodexConfig(home)
    const command = 'npx -y @agentclientprotocol/codex-acp@^2.13.0'
    const codexConfig = JSON.stringify({ model_provider: 'litellm' })

    expect(() =>
      applyVarlockSpawn(
        withVarlock(home, false, {
          agent: codexCustomAgent(command),
          customCommand: command,
          argv: ['env', `CODEX_CONFIG=${codexConfig}`, 'npx'],
          customEnv: { CODEX_CONFIG: codexConfig },
        }),
      ),
    ).toThrow(VARLOCK_LOCKED_MESSAGE)
  })

  it('reports the same clear message for an OpenCode setup that relies on varlock', () => {
    const home = tempHome()
    addVarlock(home)
    writeOpenCodeConfig(home, '{env:LITELLM_API_KEY}')
    const command = join(home, '.opencode/bin/opencode')

    try {
      applyVarlockSpawn(
        withVarlock(home, false, {
          agent: opencodeAgent(`${command} acp`),
          customCommand: `${command} acp`,
          argv: [command, 'acp'],
        }),
      )
      throw new Error('expected a setup error')
    } catch (error) {
      expect(error).toBeInstanceOf(AcpAgentSetupError)
      expect((error as AcpAgentSetupError).code).toBe('varlock_locked')
      expect((error as Error).message).toBe(VARLOCK_LOCKED_MESSAGE)
    }
  })

  it('leaves a locked varlock out of the way when the agent has its own credentials', () => {
    const home = tempHome()
    addVarlock(home)
    const keyFile = join(home, '.config/opencode/.key')
    write(keyFile, 'stored-key\n', 0o600)
    writeOpenCodeConfig(home, `{file:${keyFile}}`)
    const command = join(home, '.opencode/bin/opencode')
    const argv = [command, 'acp']

    const result = applyVarlockSpawn(
      withVarlock(home, false, {
        agent: opencodeAgent(`${command} acp`),
        customCommand: `${command} acp`,
        argv,
      }),
    )

    expect(result).toEqual({ argv, via: 'unchanged' })
  })
})

describe('applyVarlockSpawn — no varlock', () => {
  it('starts OpenCode unchanged when its config credential resolves', () => {
    const home = tempHome()
    writeOpenCodeConfig(home, '{env:LITELLM_API_KEY}')
    const command = join(home, '.opencode/bin/opencode')
    const argv = [command, 'acp']

    const result = applyVarlockSpawn(
      withoutVarlock(
        home,
        { PATH: '/usr/bin:/bin', LITELLM_API_KEY: 'sk-test' },
        {
          agent: opencodeAgent(`${command} acp`),
          customCommand: `${command} acp`,
          argv,
        },
      ),
    )

    expect(result).toEqual({ argv, via: 'unchanged' })
  })

  it('starts OpenCode unchanged when a {file:...} credential exists', () => {
    const home = tempHome()
    const keyFile = join(home, '.config/opencode/.key')
    write(keyFile, 'stored-key\n', 0o600)
    writeOpenCodeConfig(home, `{file:${keyFile}}`)
    const command = join(home, '.opencode/bin/opencode')
    const argv = [command, 'acp']

    const result = applyVarlockSpawn(
      withoutVarlock(
        home,
        { PATH: '/usr/bin:/bin' },
        {
          agent: opencodeAgent(`${command} acp`),
          customCommand: `${command} acp`,
          argv,
        },
      ),
    )

    expect(result).toEqual({ argv, via: 'unchanged' })
  })

  it('starts Codex unchanged when its configured env_key is present', () => {
    const home = tempHome()
    writeCodexConfig(home)
    const command = 'npx -y @agentclientprotocol/codex-acp@^2.13.0'
    const codexConfig = JSON.stringify({ model_provider: 'litellm' })
    const argv = ['env', `CODEX_CONFIG=${codexConfig}`, 'npx']

    const result = applyVarlockSpawn(
      withoutVarlock(
        home,
        { PATH: '/usr/bin:/bin', LITELLM_API_KEY: 'sk-test' },
        {
          agent: codexCustomAgent(command),
          customCommand: command,
          argv,
          customEnv: { CODEX_CONFIG: codexConfig },
        },
      ),
    )

    expect(result).toEqual({ argv, via: 'unchanged' })
  })

  it('starts Codex unchanged when ChatGPT sign-in is stored in auth.json', () => {
    const home = tempHome()
    write(
      join(home, '.codex/auth.json'),
      JSON.stringify({ tokens: { access_token: 'signed-in' } }),
      0o600,
    )
    const argv = ['env', 'CODEX_CONFIG={}', 'bun']

    const result = applyVarlockSpawn(
      withoutVarlock(
        home,
        { PATH: '/usr/bin:/bin' },
        { agentType: 'codex', argv },
      ),
    )

    expect(result).toEqual({ argv, via: 'unchanged' })
  })

  it('rejects OpenCode with no credentials with an auth-login hint', () => {
    const home = tempHome()
    writeOpenCodeConfig(home, '{env:LITELLM_API_KEY}')
    const command = join(home, '.opencode/bin/opencode')

    try {
      applyVarlockSpawn(
        withoutVarlock(
          home,
          { PATH: '/usr/bin:/bin' },
          {
            agent: opencodeAgent(`${command} acp`),
            customCommand: `${command} acp`,
            argv: [command, 'acp'],
          },
        ),
      )
      throw new Error('expected a setup error')
    } catch (error) {
      expect(error).toBeInstanceOf(AcpAgentSetupError)
      expect((error as AcpAgentSetupError).code).toBe('agent_not_signed_in')
      expect((error as Error).message).toBe(OPENCODE_SIGNED_OUT_MESSAGE)
    }
  })

  it('rejects Codex with no sign-in or env_key with a codex-login hint', () => {
    const home = tempHome()

    try {
      applyVarlockSpawn(
        withoutVarlock(
          home,
          { PATH: '/usr/bin:/bin' },
          { agentType: 'codex', argv: ['env', 'CODEX_CONFIG={}', 'bun'] },
        ),
      )
      throw new Error('expected a setup error')
    } catch (error) {
      expect(error).toBeInstanceOf(AcpAgentSetupError)
      expect((error as AcpAgentSetupError).code).toBe('agent_not_signed_in')
      expect((error as Error).message).toBe(CODEX_SIGNED_OUT_MESSAGE)
    }
  })
})

describe('applyVarlockSpawn — Codex provider validation', () => {
  it('refuses a model_provider missing from the user Codex config instead of forcing one', () => {
    const home = tempHome()
    addVarlock(home)
    writeCodexConfig(home)
    const command = 'npx -y @agentclientprotocol/codex-acp@^1.10.0'
    const codexConfig = JSON.stringify({
      model: 'deepseek-v4.1-flash-uncensored',
      model_provider: 'explabs',
    })

    try {
      applyVarlockSpawn(
        withVarlock(home, true, {
          agent: codexCustomAgent(command),
          customCommand: command,
          argv: ['env', `CODEX_CONFIG=${codexConfig}`, 'npx'],
          customEnv: { CODEX_CONFIG: codexConfig },
        }),
      )
      throw new Error('expected a setup error')
    } catch (error) {
      expect(error).toBeInstanceOf(AcpAgentSetupError)
      expect((error as AcpAgentSetupError).code).toBe('codex_provider_unknown')
      expect((error as Error).message).toContain('explabs')
      expect((error as Error).message).toContain('not defined')
    }
  })
})

/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { afterEach, describe, expect, it } from 'bun:test'
import type { spawnSync as realSpawnSync } from 'node:child_process'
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
  buildVarlockInvocation,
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
  addVarlockConfig(home)
  write(
    join(home, '.config/varlock/shims/opencode'),
    '#!/bin/sh\nexit 0\n',
    0o755,
  )
}

function addVarlockConfig(home: string): void {
  write(
    join(home, '.config/varlock/global/.env.schema'),
    '# @proxy(domain="ai.anshullabs.com")\nLITELLM_API_KEY=\n',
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
  modelId: string | undefined = 'litellm/deepseek-v4.1-flash',
): Pick<AcpAgentDefinition, 'type' | 'customConfig' | 'modelId'> {
  return {
    type: 'custom',
    modelId,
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

  it('starts OpenCode unchanged when its configured provider has no credentials', () => {
    const home = tempHome()
    writeOpenCodeConfig(home, '{env:LITELLM_API_KEY}')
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

  it('starts OpenCode with a built-in provider unchanged when no credentials are found', () => {
    const home = tempHome()
    write(join(home, '.config/opencode/opencode.json'), JSON.stringify({}))
    write(join(home, '.local/share/opencode/auth.json'), '{}')
    const command = join(home, '.opencode/bin/opencode')
    const argv = [command, 'acp']

    const result = applyVarlockSpawn(
      withoutVarlock(
        home,
        { PATH: '/usr/bin:/bin' },
        {
          agent: opencodeAgent(`${command} acp`, 'opencode/big-pickle'),
          customCommand: `${command} acp`,
          argv,
        },
      ),
    )

    expect(result).toEqual({ argv, via: 'unchanged' })
  })

  it('starts a built-in OpenCode provider unchanged even with a locked varlock', () => {
    const home = tempHome()
    addVarlock(home)
    write(join(home, '.config/opencode/opencode.json'), JSON.stringify({}))
    write(join(home, '.local/share/opencode/auth.json'), '{}')
    const command = join(home, '.opencode/bin/opencode')
    const argv = [command, 'acp']

    const result = applyVarlockSpawn(
      withVarlock(home, false, {
        agent: opencodeAgent(`${command} acp`, 'opencode/big-pickle'),
        customCommand: `${command} acp`,
        argv,
      }),
    )

    expect(result).toEqual({ argv, via: 'unchanged' })
  })

  it('starts Codex unchanged when no sign-in or env_key is found', () => {
    const home = tempHome()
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

function windowsVarlockInstall(home: string): {
  binary: string
  cliPath: string
  nodePath: string
  nodeDir: string
} {
  const npmDir = join(home, 'npm')
  const binary = join(npmDir, 'varlock.cmd')
  const cliPath = join(npmDir, 'node_modules/varlock/bin/cli.js')
  const nodeDir = join(home, 'nodejs')
  const nodePath = join(nodeDir, 'node.exe')
  write(binary, '@echo off\r\n')
  write(cliPath, '// varlock cli\n')
  write(nodePath, '')
  return { binary, cliPath, nodePath, nodeDir }
}

function windowsProbeInput(
  home: string,
  install: ReturnType<typeof windowsVarlockInstall>,
  spawnSync: typeof realSpawnSync,
  extra: Partial<VarlockSpawnInput> = {},
): VarlockSpawnInput {
  const command = join(home, '.opencode/bin/opencode')
  return {
    agentType: 'custom',
    agent: opencodeAgent(`${command} acp`),
    customCommand: `${command} acp`,
    argv: [command, 'acp'],
    env: {
      PATH: install.nodeDir,
      ComSpec: 'C:\\Windows\\System32\\cmd.exe',
    },
    home,
    platform: 'win32',
    resolveLoginShellPath: () => undefined,
    resolveVarlockBinary: () => install.binary,
    spawnSync,
    ...extra,
  }
}

describe('applyVarlockSpawn — Windows .cmd and uncertain probes', () => {
  it('launches unchanged when probing a Windows .cmd varlock fails with EINVAL', () => {
    const home = tempHome()
    addVarlockConfig(home)
    writeOpenCodeConfig(home, '{env:LITELLM_API_KEY}')
    const install = windowsVarlockInstall(home)
    const argv = [join(home, '.opencode/bin/opencode'), 'acp']
    let calls = 0
    const throwingSpawn = (() => {
      calls += 1
      throw Object.assign(new Error('spawnSync EINVAL'), { code: 'EINVAL' })
    }) as unknown as typeof realSpawnSync

    const result = applyVarlockSpawn(
      windowsProbeInput(home, install, throwingSpawn, {
        argv,
      }),
    )

    expect(calls).toBeGreaterThan(0)
    expect(result).toEqual({ argv, via: 'unchanged' })
  })

  it('throws varlock_locked when status succeeds with no session and credentials are missing', () => {
    const home = tempHome()
    addVarlockConfig(home)
    writeOpenCodeConfig(home, '{env:LITELLM_API_KEY}')
    const install = windowsVarlockInstall(home)
    const seen: Array<{ command: string; args: string[] }> = []
    const spawn = ((command: string, args: string[]) => {
      seen.push({ command, args })
      return {
        status: 0,
        stdout: '[]',
        stderr: '',
        error: undefined,
      }
    }) as unknown as typeof realSpawnSync

    expect(() =>
      applyVarlockSpawn(windowsProbeInput(home, install, spawn)),
    ).toThrow(VARLOCK_LOCKED_MESSAGE)
    expect(seen[0]?.command).toBe(install.nodePath)
    expect(seen[0]?.args.slice(0, 5)).toEqual([
      install.cliPath,
      'proxy',
      'status',
      '--format',
      'json',
    ])
  })

  it('launches unchanged for every failed probe shape', () => {
    const home = tempHome()
    addVarlockConfig(home)
    writeOpenCodeConfig(home, '{env:LITELLM_API_KEY}')
    const install = windowsVarlockInstall(home)
    const argv = [join(home, '.opencode/bin/opencode'), 'acp']
    const failures = [
      { status: 1, stdout: '', stderr: '', error: undefined },
      {
        status: null,
        stdout: '',
        stderr: '',
        error: Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' }),
      },
      { status: 0, stdout: 'not json', stderr: '', error: undefined },
      { status: 0, stdout: '{"not":"an array"}', stderr: '', error: undefined },
      { status: 0, stdout: '', stderr: '', error: undefined },
    ]
    for (const failure of failures) {
      const spawn = (() => failure) as unknown as typeof realSpawnSync
      const result = applyVarlockSpawn(
        windowsProbeInput(home, install, spawn, { argv }),
      )
      expect(result).toEqual({ argv, via: 'unchanged' })
    }
  })

  it('returns unchanged when the agent does not need varlock even if unlocked', () => {
    const home = tempHome()
    addVarlock(home)
    writeOpenCodeConfig(home, 'literal-api-key')
    const command = join(home, '.opencode/bin/opencode')
    const argv = [command, 'acp']

    const result = applyVarlockSpawn(
      withVarlock(home, true, {
        agent: opencodeAgent(`${command} acp`),
        customCommand: `${command} acp`,
        argv,
      }),
    )

    expect(result).toEqual({ argv, via: 'unchanged' })
  })

  it('finds a .cmd shim for a Windows program', () => {
    const home = tempHome()
    addVarlockConfig(home)
    const shim = join(home, '.config/varlock/shims/opencode.cmd')
    write(shim, '@echo off\r\n')
    writeOpenCodeConfig(home, '{env:LITELLM_API_KEY}')
    const command = join(home, '.opencode/bin/opencode')
    const argv = [command, 'acp']

    const result = applyVarlockSpawn(
      withVarlock(home, true, {
        platform: 'win32',
        agent: opencodeAgent(`${command} acp`),
        customCommand: `${command} acp`,
        argv,
      }),
    )

    expect(result).toEqual({ argv: [shim, 'acp'], via: 'shim' })
  })

  it('wraps proxy run through node for a Windows .cmd varlock', () => {
    const home = tempHome()
    addVarlockConfig(home)
    writeCodexConfig(home)
    const install = windowsVarlockInstall(home)
    const argv = [
      'env',
      'CODEX_CONFIG={"model_provider":"litellm"}',
      install.nodePath,
      '--eval',
      'source',
    ]

    const result = applyVarlockSpawn({
      agentType: 'codex',
      argv,
      customEnv: { CODEX_CONFIG: '{"model_provider":"litellm"}' },
      env: { PATH: install.nodeDir, ComSpec: 'C:\\Windows\\System32\\cmd.exe' },
      home,
      platform: 'win32',
      resolveLoginShellPath: () => undefined,
      resolveVarlockBinary: () => install.binary,
      resolveVarlockSession: () => 'sess-win',
      resolveVarlockProvidedKeys: () => new Set(['LITELLM_API_KEY']),
    })

    expect(result.via).toBe('varlock-proxy')
    expect(result.argv).toEqual([
      install.nodePath,
      install.cliPath,
      'proxy',
      'run',
      '--session',
      'sess-win',
      '--',
      ...argv,
    ])
  })

  it('falls back to cmd.exe when the .cmd shim has no node CLI beside it', () => {
    const invocation = buildVarlockInvocation(
      'C:\\Users\\me\\AppData\\Roaming\\npm\\varlock.cmd',
      ['proxy', 'status', '--format', 'json'],
      { ComSpec: 'C:\\Windows\\System32\\cmd.exe' },
      'win32',
    )

    expect(invocation.windowsVerbatimArguments).toBe(true)
    expect(invocation.argv.slice(0, 4)).toEqual([
      'C:\\Windows\\System32\\cmd.exe',
      '/d',
      '/s',
      '/c',
    ])
    expect(invocation.argv[4]).toContain('varlock.cmd')
    expect(invocation.argv[4]).toContain('proxy')
  })
})

describe('analyzeOpenCode — provider and providers merge', () => {
  function writeConfig(home: string, config: unknown): void {
    write(join(home, '.config/opencode/opencode.json'), JSON.stringify(config))
  }

  it('reads the chosen provider from config.provider and ignores other providers', () => {
    const home = tempHome()
    addVarlock(home)
    writeConfig(home, {
      providers: {
        other: { settings: { apiKey: 'literal-other-key' } },
      },
      provider: {
        litellm: {
          settings: {
            baseURL: 'https://example.invalid/v1',
            apiKey: '{env:LITELLM_API_KEY}',
          },
        },
      },
    })
    const command = join(home, '.opencode/bin/opencode')

    expect(() =>
      applyVarlockSpawn(
        withVarlock(home, false, {
          agent: opencodeAgent(`${command} acp`),
          customCommand: `${command} acp`,
          argv: [command, 'acp'],
        }),
      ),
    ).toThrow(VARLOCK_LOCKED_MESSAGE)
  })

  it('merges provider and providers entries for the same provider', () => {
    const home = tempHome()
    writeConfig(home, {
      providers: {
        litellm: { settings: { apiKey: 'literal-key' } },
      },
      provider: {
        litellm: { settings: { baseURL: 'https://example.invalid/v1' } },
      },
    })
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

  it('leaves the spawn unchanged when the model provider cannot be told', () => {
    const home = tempHome()
    addVarlock(home)
    writeOpenCodeConfig(home, '{env:LITELLM_API_KEY}')
    const command = join(home, '.opencode/bin/opencode')
    const argv = [command, 'acp']

    const result = applyVarlockSpawn(
      withVarlock(home, false, {
        agent: opencodeAgent(`${command} acp`, ''),
        customCommand: `${command} acp`,
        argv,
      }),
    )

    expect(result).toEqual({ argv, via: 'unchanged' })
  })

  it('uses the top-level config model when the agent has no model id', () => {
    const home = tempHome()
    addVarlock(home)
    writeConfig(home, {
      model: 'litellm/deepseek-v4.1-flash',
      provider: {
        litellm: {
          settings: { apiKey: '{env:LITELLM_API_KEY}' },
        },
      },
    })
    const command = join(home, '.opencode/bin/opencode')

    expect(() =>
      applyVarlockSpawn(
        withVarlock(home, false, {
          agent: opencodeAgent(`${command} acp`, ''),
          customCommand: `${command} acp`,
          argv: [command, 'acp'],
        }),
      ),
    ).toThrow(VARLOCK_LOCKED_MESSAGE)
  })
})

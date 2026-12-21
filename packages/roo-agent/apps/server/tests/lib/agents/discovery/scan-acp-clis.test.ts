import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import type { AcpAgentDefinition } from '../../../../src/lib/agents/agent-types'
import { KNOWN_ACP_CLIS } from '../../../../src/lib/agents/discovery/known-acp-clis'
import {
  type DetectedCli,
  detectInstalledClis,
  findConfiguredAgent,
  findExecutable,
  helpAdvertises,
  parseVersion,
  resolveScanEnvironment,
  runProbeCommand,
  type ScanEnvironment,
  scanAndAddAgents,
  shimSpawnTarget,
} from '../../../../src/lib/agents/discovery/scan-acp-clis'
import type { CreateAcpAgentInput } from '../../../../src/lib/agents/storage/acp-agent-store'

let root: string
let shellBin: string
let installerBin: string

const isWindows = process.platform === 'win32'

function cliPath(dir: string, name: string): string {
  return join(dir, isWindows ? `${name}.cmd` : name)
}

function fakeCli(
  dir: string,
  name: string,
  { version, help }: { version?: string; help?: string } = {},
) {
  const path = cliPath(dir, name)
  if (isWindows) {
    writeFileSync(
      path,
      [
        '@echo off',
        ...(version ? ['if "%~1"=="--version" goto version'] : []),
        ...(help ? ['if "%~1"=="--help" goto help'] : []),
        'exit /b 1',
        ':version',
        `echo(${version ?? ''}`,
        'exit /b 0',
        ':help',
        ...(help ?? '').split('\n').map((line) => `echo(${line}`),
        'exit /b 0',
        '',
      ].join('\r\n'),
    )
    return
  }
  writeFileSync(
    path,
    [
      '#!/bin/sh',
      'case "$1" in',
      ...(version ? [`  --version) printf '%s\\n' '${version}' ;;`] : []),
      ...(help ? [`  --help) printf '%s\\n' '${help}' ;;`] : []),
      '  *) exit 1 ;;',
      'esac',
      '',
    ].join('\n'),
    { mode: 0o755 },
  )
}

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'acp-scan-'))
  shellBin = join(root, 'shell-bin')
  installerBin = join(root, 'installer bin')
  mkdirSync(shellBin)
  mkdirSync(installerBin)
  fakeCli(shellBin, 'claude', { version: '2.1.0 (Claude Code)' })
  fakeCli(shellBin, 'gemini', {
    version: '0.9.0',
    help: 'Options:\n  --experimental-acp  Start in ACP mode',
  })
  fakeCli(shellBin, 'goose', {
    version: 'goose 1.0',
    help: 'Commands:\n  session  Start a session',
  })
  // Found only in an installer directory the launcher's PATH lacks.
  fakeCli(installerBin, 'opencode', {
    version: 'opencode v2.0',
    help: 'Commands:\n  acp   Start an ACP server',
  })
  mkdirSync(cliPath(shellBin, 'codex'))
})

afterAll(() => {
  rmSync(root, { recursive: true, force: true })
})

function environment(): ScanEnvironment {
  return {
    searchPath: [shellBin, installerBin].join(delimiter),
    launchPath: shellBin,
    platform: process.platform,
    env: process.env,
  }
}

function agent(
  overrides: Partial<AcpAgentDefinition> & Pick<AcpAgentDefinition, 'type'>,
): AcpAgentDefinition {
  return {
    id: crypto.randomUUID(),
    name: 'Agent',
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  }
}

function knownCli(kind: string) {
  const cli = KNOWN_ACP_CLIS.find((entry) => entry.kind === kind)
  if (!cli) throw new Error(`No catalog entry for ${kind}`)
  return cli
}

class MemoryStore {
  agents: AcpAgentDefinition[] = []
  failFor = new Set<string>()
  async list() {
    return [...this.agents]
  }
  async create(input: CreateAcpAgentInput) {
    if (this.failFor.has(input.name)) throw new Error('disk full')
    const created = agent({ ...input })
    this.agents.push(created)
    return created
  }
}

describe('findExecutable', () => {
  it('finds CLI files on PATH and ignores directories and missing programs', () => {
    const { searchPath, platform } = environment()
    expect(findExecutable('claude', searchPath, platform)).toBe(
      cliPath(shellBin, 'claude'),
    )
    expect(findExecutable('opencode', searchPath, platform)).toBe(
      cliPath(installerBin, 'opencode'),
    )
    expect(findExecutable('codex', searchPath, platform)).toBeNull()
    expect(findExecutable('kimi', searchPath, platform)).toBeNull()
  })

  it.skipIf(isWindows)('requires POSIX execute permission on CLI files', () => {
    const path = join(shellBin, 'without-execute-permission')
    writeFileSync(path, '#!/bin/sh\nexit 0\n')
    chmodSync(path, 0o644)
    expect(findExecutable('without-execute-permission', shellBin)).toBeNull()
  })
})

describe('shimSpawnTarget', () => {
  it('quotes a Windows .cmd shim under a folder with a space for cmd.exe', () => {
    const shim = 'C:\\Users\\John Smith\\AppData\\Roaming\\npm\\gemini.cmd'
    expect(shimSpawnTarget(shim, 'win32')).toEqual({
      file: `"${shim}"`,
      shell: true,
    })
  })

  it('spawns executables directly', () => {
    expect(shimSpawnTarget('C:\\Tools\\goose.exe', 'win32')).toEqual({
      file: 'C:\\Tools\\goose.exe',
      shell: false,
    })
    expect(shimSpawnTarget('/usr/local/bin/gemini.cmd', 'darwin')).toEqual({
      file: '/usr/local/bin/gemini.cmd',
      shell: false,
    })
  })
})

describe('runProbeCommand', () => {
  it('returns after its timeout when a child process holds the output open', async () => {
    const started = Date.now()
    // The probe is killed first. Its child still owns the inherited pipes.
    const child =
      'console.log("child ready", process.pid); setTimeout(() => {}, 22_000)'
    const probe = `
      require('node:child_process').spawn(
        process.execPath, ['-e', ${JSON.stringify(child)}],
        { stdio: ['ignore', 'inherit', 'inherit'] }
      )
    `
    const result = await runProbeCommand(
      process.execPath,
      ['-e', probe],
      process.env,
    )
    const childPid = Number(/child ready (\d+)/.exec(result.stdout)?.[1])
    const elapsed = Date.now() - started
    if (childPid > 0 && elapsed < 20_000) {
      try {
        process.kill(childPid, 'SIGTERM')
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error
      }
    }
    expect(childPid).toBeGreaterThan(0)
    expect(result.ok).toBe(false)
    expect(elapsed).toBeLessThan(20_000)
  }, 25_000)
})

describe('helpAdvertises', () => {
  it('matches flags exactly and subcommands at line start', () => {
    const help = 'Options:\n  --experimental-acp  ACP\n  --acp-port N\n'
    expect(helpAdvertises(help, { kind: 'flag', flag: '--acp' })).toBe(false)
    expect(
      helpAdvertises(help, { kind: 'flag', flag: '--experimental-acp' }),
    ).toBe(true)
    expect(
      helpAdvertises('Commands:\n  acp  Start ACP\n', {
        kind: 'subcommand',
        name: 'acp',
      }),
    ).toBe(true)
    expect(
      helpAdvertises('Use acp for editors', {
        kind: 'subcommand',
        name: 'acp',
      }),
    ).toBe(false)
  })
})

describe('parseVersion', () => {
  it('takes the first line and strips ANSI escapes', () => {
    expect(
      parseVersion({
        ok: true,
        stdout: '\n\u001b[1mv1.2\u001b[0m\nmore',
        stderr: '',
      }),
    ).toBe('v1.2')
    expect(parseVersion({ ok: false, stdout: '', stderr: '' })).toBeNull()
  })
})

describe('detectInstalledClis', () => {
  it('pins a working ACP executable shadowed by an earlier PATH entry', async () => {
    const shadowBin = join(root, 'shadow-bin')
    mkdirSync(shadowBin)
    fakeCli(shadowBin, 'opencode')
    const searchPath = [shadowBin, installerBin].join(delimiter)
    const [detected] = await detectInstalledClis({
      catalog: [knownCli('opencode')],
      environment: { ...environment(), searchPath, launchPath: searchPath },
    })

    expect(detected.path).toBe(cliPath(installerBin, 'opencode'))
    expect(detected.launch).toEqual({
      agentType: 'custom',
      command: `"${cliPath(installerBin, 'opencode')}" acp`,
    })
  })

  it('detects CLIs on a fake PATH and picks the advertised ACP mode', async () => {
    const detected = await detectInstalledClis({ environment: environment() })
    const byKind = Object.fromEntries(detected.map((cli) => [cli.kind, cli]))

    expect(Object.keys(byKind).sort()).toEqual([
      'claude',
      'gemini',
      'goose',
      'opencode',
    ])
    expect(byKind.claude).toMatchObject({
      path: cliPath(shellBin, 'claude'),
      version: '2.1.0 (Claude Code)',
      launch: { agentType: 'claude' },
    })
    expect(byKind.gemini?.launch).toEqual({
      agentType: 'custom',
      command: 'gemini --experimental-acp',
    })
    // Help lists no ACP mode: reported, never given a guessed command.
    expect(byKind.goose?.launch).toBeNull()
    expect(byKind.goose?.unavailableReason).toContain('no ACP mode')
    // Outside the launcher's PATH, so saved by (quoted) absolute path.
    expect(byKind.opencode).toMatchObject({
      version: 'opencode v2.0',
      launch: {
        agentType: 'custom',
        command: `"${cliPath(installerBin, 'opencode')}" acp`,
      },
    })
  })
})

describe('findConfiguredAgent', () => {
  const claude = knownCli('claude')
  const codex = knownCli('codex')
  const opencode = knownCli('opencode')

  it('matches built-ins by type, custom agents by program, adapter or icon', () => {
    expect(
      findConfiguredAgent(claude, [agent({ type: 'claude' })]),
    ).toBeTruthy()
    expect(findConfiguredAgent(claude, [agent({ type: 'codex' })])).toBeFalsy()
    expect(
      findConfiguredAgent(codex, [
        agent({
          type: 'custom',
          customConfig: { command: 'npx -y @agentclientprotocol/codex-acp@^1' },
        }),
      ]),
    ).toBeTruthy()
    expect(
      findConfiguredAgent(opencode, [
        agent({
          type: 'custom',
          customConfig: { command: '/Users/me/.opencode/bin/opencode acp' },
        }),
      ]),
    ).toBeTruthy()
    expect(
      findConfiguredAgent(opencode, [
        agent({
          type: 'custom',
          customConfig: { command: 'my-wrapper --stdio', icon: 'opencode' },
        }),
      ]),
    ).toBeTruthy()
    expect(
      findConfiguredAgent(opencode, [
        agent({ type: 'custom', customConfig: { command: 'gemini --acp' } }),
      ]),
    ).toBeFalsy()
  })
})

describe('scanAndAddAgents', () => {
  const detected: DetectedCli[] = [
    {
      kind: 'claude',
      name: 'Claude Code',
      path: '/bin/claude',
      version: '2.1',
      launch: { agentType: 'claude' },
    },
    {
      kind: 'gemini',
      name: 'Gemini CLI',
      path: '/bin/gemini',
      version: '0.9',
      launch: { agentType: 'custom', command: 'gemini --acp' },
    },
    {
      kind: 'goose',
      name: 'Goose',
      path: '/bin/goose',
      version: null,
      launch: null,
      unavailableReason: 'no ACP mode',
    },
  ]

  it('adds only unconfigured, launchable CLIs and never duplicates', async () => {
    const store = new MemoryStore()
    const existing = agent({
      type: 'claude',
      name: 'My Claude',
      modelId: 'opus',
    })
    store.agents.push(existing)

    const first = await scanAndAddAgents({
      store,
      detect: async () => detected,
    })
    expect(first.found).toEqual([
      expect.objectContaining({
        kind: 'claude',
        alreadyConfigured: true,
        configuredAgentId: existing.id,
      }),
      expect.objectContaining({
        kind: 'gemini',
        alreadyConfigured: false,
        acpCommand: 'gemini --acp',
      }),
      expect.objectContaining({
        kind: 'goose',
        alreadyConfigured: false,
        unavailableReason: 'no ACP mode',
      }),
    ])
    expect(first.added).toEqual([
      expect.objectContaining({
        kind: 'gemini',
        name: 'Gemini CLI',
        type: 'custom',
      }),
    ])
    expect(store.agents[1]?.customConfig).toEqual({
      command: 'gemini --acp',
      icon: 'gemini',
    })
    // The existing agent is untouched.
    expect(store.agents[0]).toEqual(existing)

    const second = await scanAndAddAgents({
      store,
      detect: async () => detected,
    })
    expect(second.added).toEqual([])
    expect(second.found.find((item) => item.kind === 'gemini')).toMatchObject({
      alreadyConfigured: true,
    })
    expect(store.agents).toHaveLength(2)
  })

  it('reports a failed create and keeps going', async () => {
    const store = new MemoryStore()
    store.failFor.add('Claude Code')
    const result = await scanAndAddAgents({
      store,
      detect: async () => detected,
    })
    expect(result.failed).toEqual([
      { kind: 'claude', name: 'Claude Code', error: 'disk full' },
    ])
    expect(result.added.map((item) => item.kind)).toEqual(['gemini'])
  })
})

describe('resolveScanEnvironment — varlock shims', () => {
  it('puts the varlock shim directory ahead of other PATH entries', () => {
    const home = join(root, 'varlock scan home')
    const shimDir = join(home, '.config', 'varlock', 'shims')
    mkdirSync(shimDir, { recursive: true })
    fakeCli(shimDir, 'opencode', {
      version: 'opencode v2.0',
      help: 'Commands:\n  acp   Start an ACP server',
    })
    const env = resolveScanEnvironment({
      home,
      env: { PATH: shellBin },
      platform: process.platform,
    })
    const delimiter = process.platform === 'win32' ? ';' : ':'
    expect(env.searchPath.split(delimiter)[0]).toBe(shimDir)
  })
})

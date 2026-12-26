/**
 * @license
 * Copyright 2025 BrowserOS
 */

import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { HOST_ACP_ADAPTER_CONFIG } from '../../../../src/lib/agents/host-acp/config'
import {
  addSpawnEnv,
  type ResolveAcpSpawnCommandInput,
  resolveAcpSpawnCommand,
} from '../../../../src/lib/agents/host-acp/launcher'

const FAKE_BUN_PATH = '/Volumes/Roo/bin/third_party/bun'
const WINDOWS_BUN_PATH =
  'C:\\Users\\shadowfax\\AppData\\Local\\Roo\\Application\\148.0.7947.97\\RooServer\\default\\resources\\bin\\third_party\\bun.exe'

const stubBunPresent: typeof import('../../../../src/lib/agents/host-acp/bundled-bun').resolveBundledBun =
  () => FAKE_BUN_PATH

const stubBunMissing: typeof import('../../../../src/lib/agents/host-acp/bundled-bun').resolveBundledBun =
  () => null

const noInstalledCli = () => null

/** No login-shell PATH, so a test never runs the real shell. */
const noLoginPath = () => undefined

/** `spec` as cmd.exe receives it: every `^` doubled by the caret escape. */
function cmdEscaped(spec: string): string {
  return spec.replaceAll('^', '^^')
}

const stubHostBunMissing: typeof import('../../../../src/lib/agents/host-acp/launcher').findHostBun =
  () => null

function decodeEnvironmentPayload(value: string | undefined): {
  argv: string[]
  env: Record<string, string>
} {
  return JSON.parse(Buffer.from(value ?? '', 'base64url').toString('utf8'))
}

describe('resolveAcpSpawnCommand', () => {
  it('returns the bundled-bun launcher for claude when the binary exists', () => {
    const out = resolveAcpSpawnCommand({
      agentType: 'claude',
      env: { PATH: '/usr/bin' },
      resourcesDir: '/fake/resources',
      resolveBundledBun: stubBunPresent,
      resolveInstalledCli: noInstalledCli,
    })
    expect(out).not.toBeNull()
    expect(out?.source).toBe('bundled-bun')
    expect(out.argv).toEqual([
      'env',
      `PATH=${dirname(FAKE_BUN_PATH)}:/usr/bin`,
      FAKE_BUN_PATH,
      'x',
      '--bun',
      '--silent',
      '--package',
      HOST_ACP_ADAPTER_CONFIG.claude.acpPackageSpec,
      HOST_ACP_ADAPTER_CONFIG.claude.acpBin,
    ])
  })

  it('returns the bundled-bun launcher for codex when the binary exists', () => {
    const out = resolveAcpSpawnCommand({
      agentType: 'codex',
      env: { PATH: '/usr/bin' },
      resourcesDir: '/fake/resources',
      resolveBundledBun: stubBunPresent,
      resolveInstalledCli: noInstalledCli,
    })
    expect(out?.source).toBe('bundled-bun')
    expect(out?.argv).toEqual([
      'env',
      `PATH=${dirname(FAKE_BUN_PATH)}:/usr/bin`,
      FAKE_BUN_PATH,
      'x',
      '--bun',
      '--silent',
      '--package',
      HOST_ACP_ADAPTER_CONFIG.codex.acpPackageSpec,
      HOST_ACP_ADAPTER_CONFIG.codex.acpBin,
    ])
  })

  it('passes Codex process configuration through the bundled launcher', () => {
    const codexConfig = JSON.stringify({
      developer_instructions: "Use Roo, not Codex's browser.\n",
    })
    const out = resolveAcpSpawnCommand({
      agentType: 'codex',
      env: { PATH: '/usr/bin' },
      resourcesDir: '/fake/resources',
      spawnEnv: {
        CODEX_CONFIG: codexConfig,
        INITIAL_AGENT_MODE: 'agent-full-access',
      },
      resolveBundledBun: stubBunPresent,
      resolveInstalledCli: noInstalledCli,
    })
    expect(out.argv).toContain(`CODEX_CONFIG=${codexConfig}`)
    expect(out.argv).toContain('INITIAL_AGENT_MODE=agent-full-access')
    expect(out.argv).toContain(`PATH=${dirname(FAKE_BUN_PATH)}:/usr/bin`)
  })

  it('falls back to the host npx command when the bundled binary is missing', () => {
    const out = resolveAcpSpawnCommand({
      agentType: 'claude',
      resourcesDir: '/fake/resources',
      resolveBundledBun: stubBunMissing,
      resolveLoginShellPath: noLoginPath,
      resolveInstalledCli: noInstalledCli,
      resolveHostBun: stubHostBunMissing,
    })
    expect(out?.source).toBe('host-npx-fallback')
    expect(out?.argv).toEqual(HOST_ACP_ADAPTER_CONFIG.claude.acpArgv)
  })

  it('prefers a Bun on the host PATH over npx', () => {
    const out = resolveAcpSpawnCommand({
      agentType: 'codex',
      env: { PATH: '/usr/bin' },
      platform: 'darwin',
      resourcesDir: '/fake/resources',
      spawnEnv: { INITIAL_AGENT_MODE: 'agent-full-access' },
      resolveBundledBun: stubBunMissing,
      resolveLoginShellPath: noLoginPath,
      resolveInstalledCli: noInstalledCli,
      resolveHostBun: () => '/usr/local/bin/bun',
    })
    expect(out?.source).toBe('host-bun')
    expect(out.argv.slice(0, 2)).toEqual([
      'env',
      'INITIAL_AGENT_MODE=agent-full-access',
    ])
    expect(out.argv.slice(2)).toEqual([
      '/usr/local/bin/bun',
      'x',
      '--bun',
      '--silent',
      '--package',
      HOST_ACP_ADAPTER_CONFIG.codex.acpPackageSpec,
      HOST_ACP_ADAPTER_CONFIG.codex.acpBin,
    ])
  })

  it('passes process configuration through the host npx fallback', () => {
    const out = resolveAcpSpawnCommand({
      agentType: 'codex',
      resourcesDir: '/fake/resources',
      spawnEnv: { INITIAL_AGENT_MODE: 'agent-full-access' },
      resolveBundledBun: stubBunMissing,
      resolveLoginShellPath: noLoginPath,
      resolveInstalledCli: noInstalledCli,
      resolveHostBun: stubHostBunMissing,
    })
    expect(out.argv[0]).toBe('env')
    expect(out.argv).toContain('INITIAL_AGENT_MODE=agent-full-access')
    expect(out.argv).toContain('npx')
    expect(out.argv).toContain(HOST_ACP_ADAPTER_CONFIG.codex.acpPackageSpec)
  })

  it('preserves a bundled bun path with spaces', () => {
    const bunWithSpaces = '/Applications/Roo App/Contents/bin/third party/bun'
    const out = resolveAcpSpawnCommand({
      agentType: 'claude',
      resourcesDir: '/Applications/Roo.app/Contents/Resources',
      resolveBundledBun: () => bunWithSpaces,
      resolveInstalledCli: noInstalledCli,
    })
    const bunIndex = out.argv.indexOf(bunWithSpaces)
    expect(out.argv[0]).toBe('env')
    expect(bunIndex).toBeGreaterThanOrEqual(0)
    expect(out.argv.slice(bunIndex)).toEqual([
      bunWithSpaces,
      'x',
      '--bun',
      '--silent',
      '--package',
      HOST_ACP_ADAPTER_CONFIG.claude.acpPackageSpec,
      HOST_ACP_ADAPTER_CONFIG.claude.acpBin,
    ])
  })

  it('uses structured argv for the Windows bundled launcher', () => {
    const out = resolveAcpSpawnCommand({
      agentType: 'codex',
      env: { Path: 'C:\\Windows\\System32' },
      resourcesDir: 'C:\\fake\\resources',
      platform: 'win32',
      spawnEnv: { INITIAL_AGENT_MODE: 'agent-full-access' },
      resolveBundledBun: () => WINDOWS_BUN_PATH,
      resolveInstalledCli: noInstalledCli,
    })

    expect(out?.source).toBe('bundled-bun')
    expect(out.argv.slice(0, 3)).toEqual([
      WINDOWS_BUN_PATH,
      '--eval',
      expect.any(String),
    ])
    const payload = decodeEnvironmentPayload(out.argv[3])
    expect(payload.argv).toEqual([
      WINDOWS_BUN_PATH,
      'x',
      '--bun',
      '--silent',
      '--package',
      HOST_ACP_ADAPTER_CONFIG.codex.acpPackageSpec,
      HOST_ACP_ADAPTER_CONFIG.codex.acpBin,
    ])
    expect(payload.env.INITIAL_AGENT_MODE).toBe('agent-full-access')
    expect(payload.env.Path).toContain('C:\\Windows\\System32')
  })

  it('uses cmd.exe for the Windows host npx fallback', () => {
    const out = resolveAcpSpawnCommand({
      agentType: 'codex',
      env: {
        ComSpec: 'C:\\Windows\\System32\\cmd.exe',
        Path: 'C:\\Windows\\System32',
      },
      platform: 'win32',
      resourcesDir: 'C:\\missing',
      spawnEnv: { INITIAL_AGENT_MODE: 'agent-full-access' },
      resolveBundledBun: stubBunMissing,
      resolveLoginShellPath: noLoginPath,
      resolveInstalledCli: noInstalledCli,
      resolveHostBun: stubHostBunMissing,
    })

    expect(out.argv.slice(0, 2)).toEqual(['node', '--eval'])
    const payload = decodeEnvironmentPayload(out.argv[3])
    expect(payload.argv.slice(0, 4)).toEqual([
      'C:\\Windows\\System32\\cmd.exe',
      '/d',
      '/s',
      '/c',
    ])
    expect(payload.argv[4]).toContain('npx')
    expect(payload.argv[4]).toContain(
      cmdEscaped(HOST_ACP_ADAPTER_CONFIG.codex.acpPackageSpec),
    )
    expect(payload.env.INITIAL_AGENT_MODE).toBe('agent-full-access')
  })

  it('wraps Windows host npx even without extra environment', () => {
    const out = resolveAcpSpawnCommand({
      agentType: 'claude',
      env: {
        ComSpec: 'C:\\Windows\\System32\\cmd.exe',
        Path: 'C:\\Windows\\System32',
      },
      platform: 'win32',
      resolveBundledBun: stubBunMissing,
      resolveLoginShellPath: noLoginPath,
      resolveInstalledCli: noInstalledCli,
      resolveHostBun: stubHostBunMissing,
    })

    expect(out.argv.slice(0, 2)).toEqual(['node', '--eval'])
    const payload = decodeEnvironmentPayload(out.argv[3])
    expect(payload.argv[0]).toBe('C:\\Windows\\System32\\cmd.exe')
    expect(payload.argv[4]).toContain(
      cmdEscaped(HOST_ACP_ADAPTER_CONFIG.claude.acpPackageSpec),
    )
  })

  it('does not replace the user Codex home', () => {
    const out = resolveAcpSpawnCommand({
      agentType: 'codex',
      resourcesDir: '/fake/resources',
      resolveBundledBun: stubBunPresent,
      resolveInstalledCli: noInstalledCli,
    })
    expect(out?.argv.join('\n')).not.toContain('CODEX_HOME')
  })

  it('names the installed Codex CLI for the adapter when one qualifies', () => {
    const out = resolveAcpSpawnCommand({
      agentType: 'codex',
      env: { PATH: '/usr/bin' },
      platform: 'darwin',
      resourcesDir: '/fake/resources',
      spawnEnv: { INITIAL_AGENT_MODE: 'agent-full-access' },
      resolveBundledBun: stubBunMissing,
      resolveLoginShellPath: noLoginPath,
      resolveHostBun: () => '/usr/local/bin/bun',
      resolveInstalledCli: (adapter) =>
        adapter === 'codex' ? '/Users/me/.local/bin/codex' : null,
    })
    expect(out.argv.slice(0, 3)).toEqual([
      'env',
      'CODEX_PATH=/Users/me/.local/bin/codex',
      'INITIAL_AGENT_MODE=agent-full-access',
    ])
    expect(out.argv).toContain(HOST_ACP_ADAPTER_CONFIG.codex.acpPackageSpec)
  })

  it('names the installed Claude Code CLI on every launcher tier', () => {
    const tiers = [
      { resolveBundledBun: stubBunPresent },
      {
        resolveBundledBun: stubBunMissing,
        resolveLoginShellPath: noLoginPath,
        resolveHostBun: () => '/usr/local/bin/bun',
      },
      {
        resolveBundledBun: stubBunMissing,
        resolveHostBun: stubHostBunMissing,
        resolveLoginShellPath: noLoginPath,
      },
    ]
    for (const tier of tiers) {
      const out = resolveAcpSpawnCommand({
        agentType: 'claude',
        env: { PATH: '/usr/bin' },
        platform: 'darwin',
        resourcesDir: '/fake/resources',
        ...tier,
        resolveInstalledCli: () => '/opt/claude/bin/claude',
      })
      expect(out.argv).toContain(
        'CLAUDE_CODE_EXECUTABLE=/opt/claude/bin/claude',
      )
    }
  })

  it('gives the bundled launcher the PATH the installed CLI was found on', () => {
    const out = resolveAcpSpawnCommand({
      agentType: 'codex',
      env: { PATH: '/usr/bin:/bin' },
      platform: 'darwin',
      resourcesDir: '/fake/resources',
      resolveBundledBun: stubBunPresent,
      resolveLoginShellPath: () => '/Users/me/.volta/bin:/usr/bin',
      resolveInstalledCli: () => '/Users/me/.volta/bin/codex',
    })
    expect(out.source).toBe('bundled-bun')
    // Roo's own programs stay first.
    expect(out.argv[2]).toStartWith(
      `PATH=${dirname(FAKE_BUN_PATH)}:/Users/me/.volta/bin:/usr/bin:/bin:`,
    )
  })

  it('lets the caller environment override the installed CLI path', () => {
    const out = resolveAcpSpawnCommand({
      agentType: 'codex',
      env: { PATH: '/usr/bin' },
      platform: 'darwin',
      spawnEnv: { CODEX_PATH: '/custom/codex' },
      resolveBundledBun: stubBunMissing,
      resolveLoginShellPath: noLoginPath,
      resolveHostBun: () => '/usr/local/bin/bun',
      resolveInstalledCli: () => '/Users/me/.local/bin/codex',
    })
    expect(out.argv).toContain('CODEX_PATH=/custom/codex')
    expect(out.argv.join('\n')).not.toContain('.local/bin/codex')
  })

  it('finds a host Bun on the login-shell PATH for a built-in agent', () => {
    let lookedUp = ''
    const out = resolveAcpSpawnCommand({
      agentType: 'claude',
      env: { PATH: '/usr/bin:/bin' },
      platform: 'darwin',
      resourcesDir: '/fake/resources',
      resolveBundledBun: stubBunMissing,
      resolveInstalledCli: noInstalledCli,
      resolveLoginShellPath: () => '/Users/me/.bun/bin:/usr/bin',
      resolveHostBun: (env) => {
        lookedUp = env.PATH ?? ''
        return '/Users/me/.bun/bin/bun'
      },
    })
    expect(lookedUp).toBe('/Users/me/.bun/bin:/usr/bin:/bin')
    expect(out.source).toBe('host-bun')
    expect(out.argv).toContain('PATH=/Users/me/.bun/bin:/usr/bin:/bin')
    expect(out.argv).toContain('/Users/me/.bun/bin/bun')
  })

  it('gives the npx fallback the login-shell PATH so a GUI-launched server finds npx', () => {
    const out = resolveAcpSpawnCommand({
      agentType: 'codex',
      env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin' },
      platform: 'darwin',
      resourcesDir: '/fake/resources',
      resolveBundledBun: stubBunMissing,
      resolveInstalledCli: noInstalledCli,
      resolveHostBun: stubHostBunMissing,
      resolveLoginShellPath: () => '/opt/homebrew/bin:/usr/local/bin:/usr/bin',
    })
    expect(out.source).toBe('host-npx-fallback')
    expect(out.argv[0]).toBe('env')
    expect(out.argv).toContain(
      'PATH=/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin',
    )
    expect(out.argv).toContain('npx')
  })

  it('does not ask the login shell when Roo ships its own Bun', () => {
    let asked = false
    const out = resolveAcpSpawnCommand({
      agentType: 'claude',
      env: { PATH: '/usr/bin' },
      platform: 'darwin',
      resourcesDir: '/fake/resources',
      resolveBundledBun: stubBunPresent,
      resolveInstalledCli: noInstalledCli,
      resolveLoginShellPath: () => {
        asked = true
        return '/opt/homebrew/bin'
      },
    })
    expect(out.source).toBe('bundled-bun')
    expect(asked).toBe(false)
  })

  it('never looks for an installed CLI for a custom agent', () => {
    let asked = false
    resolveAcpSpawnCommand({
      agentType: 'custom',
      customCommand: 'my-agent',
      platform: 'darwin',
      resolveLoginShellPath: () => undefined,
      resolveInstalledCli: () => {
        asked = true
        return '/x/codex'
      },
    })
    expect(asked).toBe(false)
  })
})

describe('resolveAcpSpawnCommand (custom)', () => {
  it('runs a custom command as given, split into argv', () => {
    const out = resolveAcpSpawnCommand({
      agentType: 'custom',
      customCommand: 'npx -y @scope/my-agent-acp --stdio',
      platform: 'darwin',
      resolveLoginShellPath: noLoginPath,
    })
    expect(out.source).toBe('custom')
    expect(out.argv).toEqual(['npx', '-y', '@scope/my-agent-acp', '--stdio'])
  })

  it.each([
    '~/.local/bin/my-agent --stdio ~/notes',
    '"~/.local/bin/my-agent" --stdio ~/notes',
  ])('finds the program in the home folder: %s', (customCommand) => {
    const out = resolveAcpSpawnCommand({
      agentType: 'custom',
      customCommand,
      platform: 'darwin',
      resolveLoginShellPath: noLoginPath,
    })
    // An argument stays as typed: `ssh host ~/agent` means the other home.
    expect(out.argv).toEqual([
      join(homedir(), '.local', 'bin', 'my-agent'),
      '--stdio',
      '~/notes',
    ])
  })

  it('injects custom env at the process-launch boundary', () => {
    const out = resolveAcpSpawnCommand({
      agentType: 'custom',
      customCommand: 'my-agent',
      spawnEnv: { MY_AGENT_KEY: 'secret' },
      platform: 'darwin',
      resolveLoginShellPath: noLoginPath,
    })
    expect(out.source).toBe('custom')
    // The value travels in the process environment, never on the command line.
    expect(out.argv).toEqual(['/usr/bin/env', 'my-agent'])
    expect(out.env).toEqual({ MY_AGENT_KEY: 'secret' })
  })

  it('keeps custom env values off the Windows command line', () => {
    const out = resolveAcpSpawnCommand({
      agentType: 'custom',
      customCommand: 'my-agent acp',
      spawnEnv: { MY_AGENT_KEY: 'fake-secret-value' },
      env: { Path: 'C:\\Tools' },
      platform: 'win32',
      resolveBundledBun: () => WINDOWS_BUN_PATH,
      resolveLoginShellPath: noLoginPath,
    })
    const payload = decodeEnvironmentPayload(out.argv[3])
    expect(payload.argv[4]).toContain('my-agent')
    expect(payload.env).toEqual({})
    expect(JSON.stringify([out.argv, payload])).not.toContain(
      'fake-secret-value',
    )
    expect(Object.keys(out.env ?? {})).toEqual(['ROO_AGENT_SPAWN_ENV'])
    expect(JSON.parse(out.env?.ROO_AGENT_SPAWN_ENV ?? '')).toEqual({
      MY_AGENT_KEY: 'fake-secret-value',
    })
  })

  it('hands the agent its values and nothing else through the Windows launcher', () => {
    // The launcher script is plain Node code, so it runs here too.
    const out = resolveAcpSpawnCommand({
      agentType: 'custom',
      customCommand: 'my-agent',
      spawnEnv: { MY_AGENT_KEY: 'fake-secret-value' },
      platform: 'win32',
      resolveBundledBun: () => process.execPath,
      resolveLoginShellPath: noLoginPath,
    })
    const print =
      'console.log(process.env.MY_AGENT_KEY, "ROO_AGENT_SPAWN_ENV" in process.env)'
    const payload = Buffer.from(
      JSON.stringify({ argv: [process.execPath, '-e', print], env: {} }),
    ).toString('base64url')
    const run = spawnSync(
      out.argv[0] as string,
      [...out.argv.slice(1, 3), payload],
      { env: { ...process.env, ...out.env }, encoding: 'utf8' },
    )
    expect(run.stdout.trim()).toBe('fake-secret-value false')
  })

  it('does not wrap the custom command in bundled-bun', () => {
    const out = resolveAcpSpawnCommand({
      agentType: 'custom',
      customCommand: 'my-agent --stdio',
      resourcesDir: '/fake/resources',
      resolveBundledBun: stubBunPresent,
      resolveInstalledCli: noInstalledCli,
      platform: 'darwin',
      resolveLoginShellPath: noLoginPath,
    })
    expect(out.argv).toEqual(['my-agent', '--stdio'])
    expect(out.argv.join(' ')).not.toContain('--package')
  })

  it('runs a Windows custom command through the bundled Bun, not Node', () => {
    const out = resolveAcpSpawnCommand({
      agentType: 'custom',
      customCommand: 'goose acp',
      env: { ComSpec: 'C:\\Windows\\System32\\cmd.exe', Path: 'C:\\Tools' },
      resourcesDir: 'C:\\fake\\resources',
      platform: 'win32',
      resolveBundledBun: () => WINDOWS_BUN_PATH,
      resolveLoginShellPath: noLoginPath,
    })
    expect(out.source).toBe('custom')
    expect(out.argv.slice(0, 2)).toEqual([WINDOWS_BUN_PATH, '--eval'])
    const payload = decodeEnvironmentPayload(out.argv[3])
    expect(payload.argv[0]).toBe('C:\\Windows\\System32\\cmd.exe')
    expect(payload.argv[4]).toContain('goose')
  })

  it('keeps Node as the Windows custom runner when Roo ships no Bun', () => {
    const out = resolveAcpSpawnCommand({
      agentType: 'custom',
      customCommand: 'goose acp',
      env: { Path: 'C:\\Tools' },
      platform: 'win32',
      resolveBundledBun: stubBunMissing,
      resolveLoginShellPath: noLoginPath,
    })
    expect(out.argv.slice(0, 2)).toEqual(['node', '--eval'])
  })

  it('prepends the login-shell PATH so profile-installed binaries resolve', () => {
    const out = resolveAcpSpawnCommand({
      agentType: 'custom',
      customCommand: 'opencode acp',
      env: { PATH: '/usr/bin' },
      platform: 'darwin',
      resolveLoginShellPath: () => '/opt/homebrew/bin:/usr/bin',
    })
    expect(out.argv).toEqual(['/usr/bin/env', 'opencode', 'acp'])
    expect(out.env).toEqual({ PATH: '/opt/homebrew/bin:/usr/bin' })
  })

  it("puts a PATH from the agent's own env before the login-shell PATH", () => {
    const out = resolveAcpSpawnCommand({
      agentType: 'custom',
      customCommand: 'my-agent acp',
      env: { PATH: '/usr/bin:/sbin' },
      platform: 'darwin',
      spawnEnv: { PATH: '/opt/special/bin:/usr/bin', API_KEY: 'test' },
      resolveLoginShellPath: () => '/opt/homebrew/bin:/usr/bin',
    })
    expect(out.env).toEqual({
      PATH: '/opt/special/bin:/usr/bin:/opt/homebrew/bin:/sbin',
      API_KEY: 'test',
    })
  })
})

/** `env` reads a leading word with "=" as a value to set, not as a program. */
describe.skipIf(process.platform === 'win32')(
  'resolveAcpSpawnCommand (program paths with "=")',
  () => {
    let dir: string
    let program: string

    beforeEach(() => {
      dir = join(mkdtempSync(join(tmpdir(), 'roo-launcher-')), 'my=dir')
      program = join(dir, 'agent')
      mkdirSync(dir)
      writeFileSync(program, '#!/bin/sh\necho "ran $AGENT_KEY $*"\n', {
        mode: 0o755,
      })
    })
    afterEach(() => rmSync(join(dir, '..'), { recursive: true }))

    /** Runs the command for real, in an environment that holds only fakes. */
    function run(
      input: Partial<ResolveAcpSpawnCommandInput> &
        Pick<ResolveAcpSpawnCommandInput, 'agentType'>,
    ) {
      const { argv, env } = resolveAcpSpawnCommand({
        env: { PATH: '/usr/bin:/bin' },
        platform: process.platform,
        spawnEnv: { AGENT_KEY: 'fake-key' },
        resolveLoginShellPath: noLoginPath,
        ...input,
      })
      const child = spawnSync(argv[0] as string, argv.slice(1), {
        env: { PATH: '/usr/bin:/bin', ...env },
        encoding: 'utf8',
      })
      return { status: child.status, stdout: child.stdout }
    }

    it('runs a custom agent', () => {
      expect(
        run({ agentType: 'custom', customCommand: `"${program}" acp --a=b` }),
      ).toEqual({ status: 0, stdout: 'ran fake-key acp --a=b\n' })
    })

    it('runs a custom agent after values set in its command', () => {
      expect(
        run({
          agentType: 'custom',
          customCommand: `AGENT_KEY=other "${program}" acp`,
        }),
      ).toEqual({ status: 0, stdout: 'ran other acp\n' })
    })

    it('runs a built-in agent through a bundled Bun', () => {
      const out = run({
        agentType: 'claude',
        resolveBundledBun: () => program,
        resolveInstalledCli: noInstalledCli,
      })
      expect(out.status).toBe(0)
      expect(out.stdout).toStartWith('ran fake-key x --bun')
    })

    it.each(['"/no/my=dir/agent"', 'my=agent'])(
      'reports %s as not found and prints no environment',
      (customCommand) => {
        expect(run({ agentType: 'custom', customCommand })).toEqual({
          status: 127,
          stdout: '',
        })
      },
    )
  },
)

describe('addSpawnEnv', () => {
  it.each(['win32', 'darwin'] as const)(
    'gives one start of a command on %s its own value',
    (platform) => {
      const { env } = resolveAcpSpawnCommand({
        agentType: 'custom',
        customCommand: 'my-agent',
        spawnEnv: { MINE: 'kept', EACH_START: 'old' },
        platform,
        resolveBundledBun: stubBunMissing,
        resolveLoginShellPath: noLoginPath,
      })
      const added = addSpawnEnv(env, { EACH_START: 'new' })
      // What the Windows environment launcher makes of it.
      const { ROO_AGENT_SPAWN_ENV: wrapped = '{}', ...rest } = added
      expect({ ...rest, ...JSON.parse(wrapped) }).toEqual({
        MINE: 'kept',
        EACH_START: 'new',
      })
    },
  )

  it('needs no variables to begin with', () => {
    expect(addSpawnEnv(undefined, { A: 'b' })).toEqual({ A: 'b' })
  })
})

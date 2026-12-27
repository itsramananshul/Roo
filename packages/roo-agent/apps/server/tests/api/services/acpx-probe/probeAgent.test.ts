/**
 * @license
 * Copyright 2025 BrowserOS
 */

import { beforeEach, describe, expect, it, mock } from 'bun:test'
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AgentProbeRequest } from 'acp-probe'
import { anyErrorLog } from '../../../../src/lib/agents/acp/start-failure'
import { HOST_ACP_ADAPTER_CONFIG } from '../../../../src/lib/agents/host-acp/config'

interface CapturedCall {
  agent?: string
  argv?: readonly string[]
  cwd?: string
  authPolicy?: string
  timeoutMs?: number
  env?: Record<string, string>
}

let lastCall: CapturedCall | null = null
let nextResult: unknown = null
/** When set, the fake probe runs this instead of returning at once. */
let runChild: ((argv: readonly string[]) => Promise<void>) | null = null
/** Whether the real acp-probe starts the command. */
let startsForReal = false

const { probeAgent: realProbeAgent } = await import('acp-probe')

mock.module('acp-probe', () => ({
  probeAgent: async (input: CapturedCall) => {
    lastCall = input
    if (startsForReal) return realProbeAgent(input as AgentProbeRequest)
    if (runChild && input.argv) await runChild(input.argv)
    return nextResult
  },
}))

const mod = await import('../../../../src/api/services/acpx-probe/probeAgent')
const {
  probeAcpAgent,
  endAllProbeAgents,
  MAX_PROBE_TIMEOUT_MS,
  withPidFile,
  windowsTreeKillArgs,
} = mod

beforeEach(() => {
  lastCall = null
  nextResult = null
  runChild = null
  startsForReal = false
  delete process.env.ROO_ACPX_PROBE_TIMEOUT_MS
})

/**
 * Windows wraps the agent command in a node `--eval` launcher whose argv and
 * env ride in a base64url payload, so assertions read both the literal argv
 * and the decoded payload.
 */
function renderArgv(argv: readonly string[]): string {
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

function baseProbeResult(overrides: Record<string, unknown> = {}) {
  return {
    agent: {
      id: 'claude',
      command: 'claude',
      argv: ['claude'],
      probedAt: '',
      durationMs: 1,
    },
    protocolVersion: 1,
    agentInfo: { name: 'claude', title: 'Claude Code', version: '0.31.4' },
    capabilities: {},
    authMethods: [],
    models: [
      { id: 'sonnet', name: 'Sonnet' },
      { id: 'haiku', name: 'Haiku' },
    ],
    modes: [],
    configOptions: [],
    reasoning: {
      configId: 'effort',
      values: ['low', 'medium', 'high'],
      defaultValue: 'medium',
    },
    modelConfig: {
      configId: 'model',
      values: ['sonnet', 'haiku'],
      currentValue: 'sonnet',
    },
    supportsConfigOption: true,
    raw: { initialize: {}, newSession: null },
    ...overrides,
  }
}

describe('probeAcpAgent — input shape', () => {
  it('rewrites a built-in type to the tier-2 npx command when no resourcesDir is supplied', async () => {
    nextResult = baseProbeResult()
    await probeAcpAgent({ type: 'claude' })
    expect(lastCall?.agent).toBeUndefined()
    expect(lastCall?.argv).toContain(
      HOST_ACP_ADAPTER_CONFIG.claude.acpPackageSpec,
    )
    expect(lastCall?.authPolicy).toBe('skip')
  })

  it('does not give up by default (largest timer delay)', async () => {
    nextResult = baseProbeResult()
    await probeAcpAgent({ type: 'claude' })
    expect(lastCall?.timeoutMs).toBe(MAX_PROBE_TIMEOUT_MS)
  })

  it('spawns the probe in the home directory, never the sidecar process.cwd()', async () => {
    const os = await import('node:os')
    nextResult = baseProbeResult()
    await probeAcpAgent({ type: 'claude' })
    expect(lastCall?.cwd).toBe(os.homedir())
  })

  it('expands ~ in the working folder', async () => {
    nextResult = baseProbeResult()
    await probeAcpAgent({ type: 'custom', command: 'my-agent', cwd: '~/proj' })
    expect(lastCall?.cwd).toBe(join(homedir(), 'proj'))
  })

  it('passes a custom agent env beside the command, never inside it', async () => {
    nextResult = baseProbeResult()
    await probeAcpAgent({
      type: 'custom',
      command: 'my-agent acp',
      env: { MY_AGENT_KEY: 'fake-secret-value' },
    })
    expect(renderArgv(lastCall?.argv ?? [])).not.toContain('fake-secret-value')
    expect(JSON.stringify(lastCall?.env)).toContain('fake-secret-value')
  })

  it('honours an explicit timeoutMs', async () => {
    nextResult = baseProbeResult()
    await probeAcpAgent({ type: 'claude', timeoutMs: 5_000 })
    expect(lastCall?.timeoutMs).toBe(5_000)
  })

  it('honours ROO_ACPX_PROBE_TIMEOUT_MS when set', async () => {
    process.env.ROO_ACPX_PROBE_TIMEOUT_MS = '300000'
    nextResult = baseProbeResult()
    await probeAcpAgent({ type: 'claude' })
    expect(lastCall?.timeoutMs).toBe(300_000)
  })

  it('ignores ROO_ACPX_PROBE_TIMEOUT_MS when below the floor', async () => {
    process.env.ROO_ACPX_PROBE_TIMEOUT_MS = '999'
    nextResult = baseProbeResult()
    await probeAcpAgent({ type: 'claude' })
    expect(lastCall?.timeoutMs).toBe(MAX_PROBE_TIMEOUT_MS)
  })
})

describe('probeAcpAgent — cancellation', () => {
  it('leaves the argv untouched when nothing can cancel it', async () => {
    nextResult = baseProbeResult()
    await probeAcpAgent({ type: 'claude' })
    expect(lastCall?.argv?.[0]).not.toBe('/bin/sh')
  })

  it.if(process.platform !== 'win32')(
    'stops the spawned adapter when the request is cancelled',
    async () => {
      const { spawn } = await import('node:child_process')
      let exit: { code: number | null; signal: string | null } | undefined
      // Run the real pid wrapper around a long sleep in place of the adapter.
      runChild = (argv) =>
        new Promise<void>((resolve) => {
          const child = spawn('/bin/sh', [
            '-c',
            argv[2] as string,
            argv[3] as string,
            'sleep',
            '30',
          ])
          child.once('exit', (code, signal) => {
            exit = { code, signal }
            resolve()
          })
        })
      nextResult = baseProbeResult()
      const controller = new AbortController()
      const pending = probeAcpAgent({
        type: 'claude',
        signal: controller.signal,
      })
      await new Promise((resolve) => setTimeout(resolve, 200))
      expect(lastCall?.argv?.[0]).toBe('/bin/sh')
      controller.abort()
      const result = await pending
      expect(exit?.signal).toBe('SIGTERM')
      expect(result.error?.code).toBe('cancelled')
    },
    10_000,
  )

  it('wraps the Windows launcher so a cancel can find the tree to kill', async () => {
    nextResult = baseProbeResult()
    await probeAcpAgent({
      type: 'claude',
      platform: 'win32',
      signal: new AbortController().signal,
    })
    const argv = lastCall?.argv ?? []
    // The launcher's own runtime runs the pid wrapper around the launcher.
    expect(argv[0]).toBe(argv[4])
    expect(argv[1]).toBe('--eval')
    expect(argv[2]).toContain('writeFileSync(pidFile')
    expect(argv[5]).toBe('--eval')
  })

  it('stops a running probe when the server shuts down', async () => {
    expect(typeof endAllProbeAgents).toBe('function')
    const { spawn } = await import('node:child_process')
    let exit: { code: number | null; signal: string | null } | undefined
    let seenPidFile = ''
    runChild = (argv) =>
      new Promise<void>((resolve) => {
        seenPidFile = argv[3] as string
        const wrapped = withPidFile(
          [process.execPath, '--eval', 'setInterval(() => {}, 1000)'],
          seenPidFile,
          process.platform,
        )
        const child = spawn(wrapped[0] as string, wrapped.slice(1), {
          stdio: 'ignore',
        })
        child.once('exit', (code, signal) => {
          exit = { code, signal }
          resolve()
        })
      })
    nextResult = baseProbeResult()
    const pending = probeAcpAgent({
      type: 'custom',
      command: 'my-agent',
      signal: new AbortController().signal,
    })
    let pid = 0
    try {
      const deadline = Date.now() + 5_000
      while (!pid && Date.now() < deadline) {
        if (seenPidFile) {
          try {
            pid = Number(readFileSync(seenPidFile, 'utf8').trim())
          } catch {
            pid = 0
          }
        }
        if (!pid) await Bun.sleep(25)
      }
      expect(pid).toBeGreaterThan(0)
      endAllProbeAgents()
      await pending
      expect(exit).toBeDefined()
    } finally {
      if (!exit) {
        if (typeof endAllProbeAgents === 'function') endAllProbeAgents()
        if (pid) {
          try {
            process.kill(pid, 'SIGKILL')
          } catch {
            // Already gone.
          }
        }
      }
      await pending.catch(() => {})
    }
  }, 10_000)

  it('waits for a probe pid file that is not written yet', async () => {
    const { spawn } = await import('node:child_process')
    let exit: { code: number | null; signal: string | null } | undefined
    runChild = (argv) => {
      const pidFile = argv[3] as string
      const wrapped = withPidFile(
        [process.execPath, '--eval', 'setInterval(() => {}, 1000)'],
        pidFile,
        process.platform,
      )
      const child = spawn(wrapped[0] as string, wrapped.slice(1), {
        stdio: 'ignore',
      })
      const ended = new Promise<void>((resolve) => {
        child.once('exit', (code, signal) => {
          exit = { code, signal }
          resolve()
        })
      })
      // Shut down before the wrapper has had a chance to write its pid.
      endAllProbeAgents()
      return ended
    }
    nextResult = baseProbeResult()
    try {
      await probeAcpAgent({
        type: 'custom',
        command: 'my-agent',
        signal: new AbortController().signal,
      })
      expect(exit).toBeDefined()
    } finally {
      endAllProbeAgents()
    }
  }, 10_000)

  it('kills the whole Windows process tree, forcefully', () => {
    expect(windowsTreeKillArgs(4242)).toEqual(['/T', '/F', '/PID', '4242'])
  })

  it('runs the Windows pid wrapper: writes its pid and passes the exit code', async () => {
    const { spawn } = await import('node:child_process')
    const { mkdtempSync, readFileSync, rmSync } = await import('node:fs')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')
    const dir = mkdtempSync(join(tmpdir(), 'roo-probe-pid-'))
    const pidFile = join(dir, 'pid')
    try {
      const argv = withPidFile(
        [process.execPath, '--eval', 'process.exit(7)'],
        pidFile,
        'win32',
      )
      const { pid, code } = await new Promise<{
        pid: number | undefined
        code: number | null
      }>((resolve) => {
        const child = spawn(argv[0] as string, argv.slice(1))
        child.once('exit', (exitCode) =>
          resolve({ pid: child.pid, code: exitCode }),
        )
      })
      expect(code).toBe(7)
      expect(Number(readFileSync(pidFile, 'utf8'))).toBe(pid as number)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, 10_000)

  it('returns cancelled without spawning when already aborted', async () => {
    const controller = new AbortController()
    controller.abort()
    const result = await probeAcpAgent({
      type: 'claude',
      signal: controller.signal,
    })
    expect(lastCall).toBeNull()
    expect(result.error?.code).toBe('cancelled')
  })
})

describe('probeAcpAgent — bundled-Bun launcher swap', () => {
  it('rewrites a claude type to the bundled-Bun command when the binary exists', async () => {
    // Sync fs avoids sibling node:fs/promises mocks leaking through Bun.
    const fs = await import('node:fs')
    const os = await import('node:os')
    const path = await import('node:path')
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bos-launcher-'))
    const binDir = path.join(tmpRoot, 'bin', 'third_party')
    fs.mkdirSync(binDir, { recursive: true })
    const bunPath = path.join(
      binDir,
      process.platform === 'win32' ? 'bun.exe' : 'bun',
    )
    fs.writeFileSync(bunPath, '#!/bin/sh\nexit 0\n', { mode: 0o755 })

    nextResult = baseProbeResult()
    await probeAcpAgent({ type: 'claude', resourcesDir: tmpRoot })
    expect(lastCall?.agent).toBeUndefined()
    expect(lastCall?.argv).toContain(bunPath)
    expect(renderArgv(lastCall?.argv ?? [])).toContain(
      HOST_ACP_ADAPTER_CONFIG.claude.acpPackageSpec,
    )

    fs.rmSync(tmpRoot, { recursive: true, force: true })
  })

  it('produces the tier-2 pinned npx command when no resourcesDir is supplied', async () => {
    nextResult = baseProbeResult()
    await probeAcpAgent({ type: 'claude' })
    expect(lastCall?.agent).toBeUndefined()
    expect(lastCall?.argv).toContain(
      HOST_ACP_ADAPTER_CONFIG.claude.acpPackageSpec,
    )
  })

  it('produces the tier-2 pinned npx command when the bundled bun binary is missing under resourcesDir', async () => {
    nextResult = baseProbeResult()
    await probeAcpAgent({
      type: 'codex',
      resourcesDir: '/nonexistent/path/that/has/no/bundled/bun',
    })
    expect(lastCall?.agent).toBeUndefined()
    expect(lastCall?.argv).toContain(
      HOST_ACP_ADAPTER_CONFIG.codex.acpPackageSpec,
    )
  })
})

describe('probeAcpAgent — normalisation', () => {
  it('uses the configOptions[id=model] picker as the model source when present', async () => {
    nextResult = baseProbeResult({
      models: [
        { id: 'sonnet', name: 'Sonnet (display)' },
        { id: 'haiku', name: 'Haiku (display)' },
      ],
      configOptions: [
        {
          id: 'model',
          name: 'Model',
          type: 'select',
          currentValue: 'sonnet',
          options: [
            { value: 'sonnet', name: 'Sonnet', description: 'Everyday' },
            { value: 'haiku', name: 'Haiku', description: 'Fast' },
          ],
        },
      ],
      modelConfig: { configId: 'model', values: ['sonnet', 'haiku'] },
    })
    const out = await probeAcpAgent({ type: 'claude' })
    expect(out.models).toEqual([
      { id: 'sonnet', name: 'Sonnet', description: 'Everyday' },
      { id: 'haiku', name: 'Haiku', description: 'Fast' },
    ])
  })

  it('returns the bare codex picker ids even when advertised models are compound <model>/<effort>', async () => {
    nextResult = baseProbeResult({
      models: [
        { id: 'gpt-5.5/low', name: 'GPT-5.5 (low)' },
        { id: 'gpt-5.5/medium', name: 'GPT-5.5 (medium)' },
        { id: 'gpt-5.3-codex/low', name: 'gpt-5.3-codex (low)' },
      ],
      configOptions: [
        {
          id: 'model',
          name: 'Model',
          type: 'select',
          currentValue: 'gpt-5.5',
          options: [
            { value: 'gpt-5.5', name: 'GPT-5.5' },
            { value: 'gpt-5.3-codex', name: 'gpt-5.3-codex' },
          ],
        },
      ],
      modelConfig: {
        configId: 'model',
        values: ['gpt-5.5', 'gpt-5.3-codex'],
        currentValue: 'gpt-5.5',
      },
    })
    const out = await probeAcpAgent({ type: 'codex' })
    expect(out.models.map((m) => m.id)).toEqual(['gpt-5.5', 'gpt-5.3-codex'])
  })

  it('falls back to advertised models when no configOptions[id=model] picker exists', async () => {
    nextResult = baseProbeResult({
      configOptions: [],
      modelConfig: null,
      reasoning: null,
      models: [
        { id: 'a', name: 'A' },
        { id: 'b', name: 'B' },
      ],
    })
    const out = await probeAcpAgent({ type: 'claude' })
    expect(out.models.map((m) => m.id)).toEqual(['a', 'b'])
    expect(out.reasoning).toBeNull()
  })

  it('splits compound `model[effort]` ids into bare models + effort list when no picker exists', async () => {
    nextResult = baseProbeResult({
      configOptions: [],
      modelConfig: null,
      reasoning: null,
      supportsConfigOption: false,
      models: [
        {
          id: 'gpt-5.3-codex[low]',
          name: 'gpt-5.3-codex (low)',
          description:
            'Coding-optimized model. Fast responses with lighter reasoning',
        },
        {
          id: 'gpt-5.3-codex[medium]',
          name: 'gpt-5.3-codex (medium)',
          description:
            'Coding-optimized model. Balances speed and reasoning depth for everyday tasks',
        },
        {
          id: 'gpt-5.5[low]',
          name: 'GPT-5.5 (low)',
          description:
            'Frontier model for complex coding, research, and real-world work. Fast responses with lighter reasoning',
        },
        {
          id: 'gpt-5.5[xhigh]',
          name: 'GPT-5.5 (xhigh)',
          description:
            'Frontier model for complex coding, research, and real-world work. Extra high reasoning depth for complex problems',
        },
      ],
    })
    const out = await probeAcpAgent({ type: 'codex' })
    expect(out.models).toEqual([
      {
        id: 'gpt-5.3-codex',
        name: 'gpt-5.3-codex',
        description: 'Coding-optimized model.',
      },
      {
        id: 'gpt-5.5',
        name: 'GPT-5.5',
        description:
          'Frontier model for complex coding, research, and real-world work.',
      },
    ])
    expect(out.reasoning).toEqual({
      values: ['low', 'medium', 'xhigh'],
      defaultValue: 'medium',
    })
  })

  it('handles the documented `model/effort` slash form as well', async () => {
    nextResult = baseProbeResult({
      configOptions: [],
      modelConfig: null,
      reasoning: null,
      supportsConfigOption: false,
      models: [
        { id: 'gpt-5.5/low', name: 'GPT-5.5 (low)' },
        { id: 'gpt-5.5/medium', name: 'GPT-5.5 (medium)' },
      ],
    })
    const out = await probeAcpAgent({ type: 'codex' })
    expect(out.models.map((m) => m.id)).toEqual(['gpt-5.5'])
    expect(out.reasoning?.values).toEqual(['low', 'medium'])
  })

  it('falls back to medium-or-first when there is no obvious default effort', async () => {
    nextResult = baseProbeResult({
      configOptions: [],
      modelConfig: null,
      reasoning: null,
      supportsConfigOption: false,
      models: [
        { id: 'foo[low]', name: 'foo (low)' },
        { id: 'foo[high]', name: 'foo (high)' },
      ],
    })
    const out = await probeAcpAgent({ type: 'codex' })
    expect(out.reasoning?.defaultValue).toBe('low')
  })

  it('forwards reasoning values and defaultValue', async () => {
    nextResult = baseProbeResult({
      reasoning: {
        configId: 'effort',
        values: ['low', 'medium', 'high', 'xhigh', 'max'],
        defaultValue: 'high',
      },
    })
    const out = await probeAcpAgent({ type: 'claude' })
    expect(out.reasoning?.values).toEqual([
      'low',
      'medium',
      'high',
      'xhigh',
      'max',
    ])
    expect(out.reasoning?.defaultValue).toBe('high')
  })

  it('returns null reasoning when the agent has no thought_level config', async () => {
    nextResult = baseProbeResult({ reasoning: null })
    const out = await probeAcpAgent({ type: 'claude' })
    expect(out.reasoning).toBeNull()
  })

  it('passes through agentInfo, supportsConfigOption, protocolVersion', async () => {
    nextResult = baseProbeResult({
      agentInfo: { name: 'codex', title: 'Codex CLI', version: '0.12.0' },
      supportsConfigOption: false,
      protocolVersion: 2,
    })
    const out = await probeAcpAgent({ type: 'codex' })
    expect(out.agentInfo).toEqual({
      name: 'codex',
      title: 'Codex CLI',
      version: '0.12.0',
    })
    expect(out.supportsConfigOption).toBe(false)
    expect(out.protocolVersion).toBe(2)
  })

  it('surfaces probe errors instead of throwing', async () => {
    nextResult = baseProbeResult({
      error: {
        code: 'auth_required',
        message: 'Agent declined session/new without credentials',
        acpError: { code: -32603, message: 'auth required' },
      },
    })
    const out = await probeAcpAgent({ type: 'claude' })
    expect(out.error?.code).toBe('auth_required')
    expect(out.error?.acpErrorCode).toBe(-32603)
  })

  it.each([
    ['env: x: No such file or directory\n', 'The agent was not found'],
    ['env: x: Permission denied\n', 'The agent could not start because its'],
  ])('knows why without an exit code: %s', async (stderr, expected) => {
    nextResult = baseProbeResult({
      error: { code: 'unknown', message: 'ACP connection closed', stderr },
    })
    const out = await probeAcpAgent({ type: 'custom', command: 'x' })
    expect(out.error?.message).toStartWith(expected)
  })

  it('knows the Windows wording for a missing command', async () => {
    nextResult = baseProbeResult({
      error: {
        code: 'agent_crashed',
        message:
          'Agent exited (code=1, signal=null) before responding to initialize',
        stderr:
          "'x' is not recognized as an internal or external command,\r\noperable program or batch file.",
      },
    })
    const out = await probeAcpAgent({ type: 'custom', command: 'x' })
    expect(out.error?.message).toStartWith('The agent was not found')
  })

  it('has what an agent said kept out of the log, answered or thrown', async () => {
    const log = (key: string) =>
      JSON.stringify(anyErrorLog(new Error(`Not probed: ${key}`)))
    const answered = 'fake-answered-0123456789'
    const thrown = 'fake-thrown-0123456789'
    expect(log(answered) + log(thrown)).toContain(answered)
    nextResult = baseProbeResult({
      error: { code: 'x', message: 'no', acpError: { data: { answered } } },
    })
    await probeAcpAgent({ type: 'claude' })
    runChild = async () => {
      throw new Error(`bad key ${thrown}`)
    }
    await expect(probeAcpAgent({ type: 'claude' })).rejects.toThrow('bad key')
    expect(log(answered)).not.toContain(answered)
    expect(log(thrown)).not.toContain(thrown)
  })
})

const FAKE_KEY = 'fake-key-0123456789'

/** Fails before or after `initialize`, the way its argument says. */
const FAILING_AGENT = `
const mode = process.argv[2]
const say = (m) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\\n')
if (mode === 'signed-out') { console.error('Please log in'); process.exit(1) }
if (mode === 'crash') { console.error('boom ' + process.env.KEY); process.exit(1) }
if (mode === 'quit') process.exit(0)
const errors = {
  login: { code: -32000, message: 'Authentication required' },
  limit: { code: -32603, message: 'Internal error', data: { details: "You've hit your usage limit." } },
  other: { code: -32602, message: 'No model is configured' },
}
for await (const line of require('node:readline').createInterface({ input: process.stdin })) {
  const r = JSON.parse(line)
  if (r.method === 'initialize') say({ id: r.id, result: { protocolVersion: mode === 'newer' ? 2 : 1, agentCapabilities: {} } })
  else if (r.method === 'session/new') {
    if (mode === 'drop') process.exit(1)
    say({ id: r.id, error: errors[mode] })
  }
}
`

describe.skipIf(process.platform === 'win32')(
  'probeAcpAgent — why an agent did not start',
  () => {
    /** Starts `command` the way the Test connection button does. */
    async function failure(command: string, cwd?: string) {
      startsForReal = true
      const result = await probeAcpAgent({
        type: 'custom',
        command,
        cwd,
        env: { KEY: FAKE_KEY },
        signal: new AbortController().signal,
      })
      return result.error?.message
    }

    async function agentFailure(mode: string, cwd?: string) {
      const dir = mkdtempSync(join(tmpdir(), 'roo-probe-failure-'))
      try {
        const script = join(dir, 'agent.js')
        writeFileSync(script, FAILING_AGENT)
        return await failure(`"${process.execPath}" "${script}" ${mode}`, cwd)
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    }

    it('says that a mistyped command was not found', async () => {
      expect(await failure('no-such-agent-xyz acp')).toBe(
        'The agent was not found on this computer. Install it, or check the command in its settings, then try again.',
      )
    })

    it('says that a file which is not a program cannot be run', async () => {
      expect(await failure('/etc/hosts')).toBe(
        'The agent could not start because its command is not a program that can be run. Check the command in its settings, then try again.',
      )
    })

    it('blames a missing working folder, not the shell', async () => {
      expect(await agentFailure('crash', '/no/such/folder')).toBe(
        'The agent could not start because its working folder does not exist. Choose another folder for it, then try again.',
      )
    })

    it('blames a working folder that is a file', async () => {
      expect(await agentFailure('crash', '/etc/hosts')).toBe(
        'The agent could not start because its working folder is a file, not a folder. Choose another folder for it, then try again.',
      )
    })

    it('does not blame the shell for a working folder it may not enter', async () => {
      const locked = mkdtempSync(join(tmpdir(), 'roo-probe-failure-'))
      chmodSync(locked, 0o000)
      try {
        expect(await agentFailure('crash', locked)).toStartWith(
          'The agent could not start.',
        )
      } finally {
        chmodSync(locked, 0o700)
        rmSync(locked, { recursive: true, force: true })
      }
    })

    it.each([
      ['signed-out', 'The agent is signed out.'],
      ['login', 'The agent is signed out.'],
      ['limit', 'The agent says its usage limit is reached.'],
      ['crash', 'The agent closed while it was starting.'],
      ['quit', 'The agent closed while it was starting.'],
      ['drop', 'The agent closed while it was starting.'],
      // What the agent answered, or what is wrong with its version.
      ['other', 'No model is configured'],
      ['newer', 'Agent advertised protocol version 2'],
    ])('%s: %s', async (mode, expected) => {
      const message = await agentFailure(mode)
      expect(message).toStartWith(expected)
      expect(message).not.toContain(FAKE_KEY)
      expect(message).not.toContain('send your message')
    })
  },
)

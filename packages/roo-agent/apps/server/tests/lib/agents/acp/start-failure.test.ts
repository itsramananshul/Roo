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
import { homedir, tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { createAcpxProvider } from '@roo/acpx-ai-provider'
import { buildAcpAgentPolicy } from '../../../../src/lib/agents/acp/acp-agent-policy'
import { AcpAgentRuntime } from '../../../../src/lib/agents/acp/acp-agent-runtime'
import {
  describeStartFailure,
  isAccountFailure,
} from '../../../../src/lib/agents/acp/start-failure'

const FAKE_KEY = 'fake-key-0123456789'
const dirs: string[] = []

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true })
})

/**
 * Answers `initialize`, then fails the way `MODE` says: `session/new`, or with
 * `turn:` the second message of the chat.
 */
const AGENT = `
const mode = process.env.MODE
const say = (m) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\\n')
if (mode === 'crash') { console.error('boom ' + process.env.KEY); process.exit(1) }
if (mode === 'crash-login') { console.error('Not logged in. Please run /login'); process.exit(1) }
const errors = {
  login: { code: -32000, message: 'Authentication required' },
  limit: { code: -32603, message: 'Internal error', data: { details: "You've hit your usage limit." } },
  other: { code: -32603, message: 'Internal error ' + process.env.KEY },
  'turn:login': { code: -32000, message: 'Authentication required' },
  'turn:tool': { code: -32603, message: 'GitHub authentication failed' },
}
let prompts = 0
for await (const line of require('node:readline').createInterface({ input: process.stdin })) {
  const r = JSON.parse(line)
  if (r.method === 'initialize') say({ id: r.id, result: { protocolVersion: 1, agentCapabilities: {} } })
  else if (r.method === 'session/prompt') {
    say(++prompts > 1 ? { id: r.id, error: errors[mode] } : { id: r.id, result: { stopReason: 'end_turn' } })
  } else if (r.method === 'session/new' && mode.startsWith('turn:')) say({ id: r.id, result: { sessionId: 's' } })
  else if (r.method === 'session/new') {
    if (mode === 'drop') process.exit(1)
    if (mode === 'quotes') {
      const request = JSON.stringify({ rules: ['Bash(curl -H "Authorization: Bearer ' + process.env.KEY + '" *)'], prompt: 'If a site needs it, the user must log in. ' + 'x'.repeat(1500) })
      say({ id: r.id, error: { code: -32603, message: 'Internal error', data: { details: 'Invalid settings: ' + request } } })
      continue
    }
    say({ id: r.id, error: errors[mode] })
  }
}
`

/** Starts a real process through the real acpx and returns what the user reads. */
async function failure(mode: string, command?: string): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), 'roo-start-failure-'))
  dirs.push(dir)
  const script = join(dir, 'agent.js')
  writeFileSync(script, AGENT)
  const provider = createAcpxProvider({
    agent: 'fake',
    cwd: dir,
    sessionKey: 'start-failure',
    sessionMode: 'persistent',
    stateDir: join(dir, 'state'),
    agentRegistryOverrides: {
      fake: command
        ? ['/usr/bin/env', command]
        : ['/usr/bin/env', process.execPath, script],
    },
    agentProcessEnv: { MODE: mode, KEY: FAKE_KEY },
  })
  const error = await provider.prepare().then(
    () => undefined,
    (cause: unknown) => cause,
  )
  await provider.close('test').catch(() => {})
  return describeStartFailure(error, { agentName: 'My Agent' })
}

/** Sends two messages in one chat and returns the errors of each. */
async function turnErrors(mode: string): Promise<string[][]> {
  const dir = mkdtempSync(join(tmpdir(), 'roo-start-failure-'))
  dirs.push(dir)
  const script = join(dir, 'agent.js')
  writeFileSync(script, AGENT)
  const runtime = new AcpAgentRuntime({
    serverPort: 1,
    rooDir: dir,
    stateDir: join(dir, 'state'),
    createProvider: (settings) =>
      createAcpxProvider({
        ...settings,
        agentRegistryOverrides: {
          [settings.agent]: ['/usr/bin/env', process.execPath, script],
        },
        agentProcessEnv: { MODE: mode, KEY: FAKE_KEY },
      }),
  })
  const errors: string[][] = []
  try {
    for (const text of ['one', 'two']) {
      const stream = await runtime.stream({
        agent: {
          id: 'fake',
          name: 'My Agent',
          type: 'custom',
          customConfig: { command: 'fake' },
          createdAt: 1,
          updatedAt: 1,
        },
        conversationId: 'c1',
        browserToolLeaseToken: 'lease',
        readOnly: false,
        messages: [{ id: text, role: 'user', parts: [{ type: 'text', text }] }],
      })
      const said: string[] = []
      for await (const chunk of stream) {
        if (chunk.type === 'error') said.push(chunk.errorText)
      }
      errors.push(said)
    }
  } finally {
    await runtime.close('fake', 'c1')
  }
  return errors
}

/**
 * What the user reads when Roo's own command for a built-in agent cannot run
 * because its working folder may not be entered. Nothing is really started.
 */
async function lockedFolderFailure(type: 'claude' | 'codex'): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), 'roo-start-failure-'))
  dirs.push(dir)
  const bin = join(dir, 'bin', 'third_party')
  mkdirSync(bin, { recursive: true })
  writeFileSync(join(bin, 'bun'), '#!/bin/sh\nexit 1\n', { mode: 0o755 })
  const locked = join(dir, 'locked')
  mkdirSync(locked)
  // Named CLIs and shell, so nothing of the machine's is asked for a version.
  const names = ['CODEX_PATH', 'CLAUDE_CODE_EXECUTABLE', 'SHELL'] as const
  const saved = names.map((name) => [name, process.env[name]] as const)
  for (const name of names) process.env[name] = '/usr/bin/false'
  try {
    const policy = await buildAcpAgentPolicy({
      agent: {
        id: type,
        name: 'My Agent',
        type,
        workingDirectory: locked,
        createdAt: 1,
        updatedAt: 1,
      },
      conversationId: 'c1',
      serverPort: 1,
      browserToolLeaseToken: 'lease',
      readOnly: false,
      resourcesDir: dir,
      rooDir: dir,
    })
    const provider = createAcpxProvider({
      agent: policy.adapter,
      cwd: policy.cwd,
      sessionKey: policy.sessionKey,
      sessionMode: 'persistent',
      stateDir: join(dir, 'state'),
      agentRegistryOverrides: policy.agentRegistryOverrides,
    })
    chmodSync(locked, 0o000)
    const error = await provider.prepare().then(
      () => undefined,
      (cause: unknown) => cause,
    )
    await provider.close('test').catch(() => {})
    expect(String(error)).toContain('Failed to spawn agent command')
    return describeStartFailure(error, {
      agentName: 'My Agent',
      workingDirectory: locked,
    })
  } finally {
    chmodSync(locked, 0o700)
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  }
}

describe.skipIf(process.platform === 'win32')('describeStartFailure', () => {
  it.each([
    ['login', 'My Agent is signed out.'],
    ['crash-login', 'My Agent is signed out.'],
    ['limit', 'My Agent says its usage limit is reached.'],
    ['crash', 'My Agent closed while it was starting.'],
    ['drop', 'My Agent closed while it was starting.'],
    ['other', 'My Agent could not start.'],
    ['quotes', 'My Agent could not start.'],
  ])('%s: %s', async (mode, expected) => {
    const message = await failure(mode)
    expect(message).toStartWith(expected)
    expect(message).not.toContain(FAKE_KEY)
    expect(message).not.toContain(tmpdir())
  })

  it('says when the agent is not installed', async () => {
    expect(await failure('', 'no-such-agent-cli')).toStartWith(
      'My Agent was not found on this computer.',
    )
  })

  it('says when the command is not a program', async () => {
    expect(await failure('', '/etc/hosts')).toStartWith(
      'My Agent could not start because its command is not a program',
    )
  })

  // The error quotes the command, and Codex's holds Roo's own instructions.
  it.each(['claude', 'codex'] as const)(
    'does not read a reason out of the %s command',
    async (type) => {
      expect(await lockedFolderFailure(type)).toStartWith(
        'My Agent could not start.',
      )
    },
  )

  it('blames a deleted working folder, not the agent', () => {
    const error = Object.assign(new Error('Failed to spawn agent command'), {
      detailCode: 'AGENT_SPAWN_ENOENT',
    })
    expect(
      describeStartFailure(error, {
        agentName: 'My Agent',
        workingDirectory: '/no/such/folder',
      }),
    ).toContain('its working folder does not exist')
  })

  it('does not call a folder given with ~ missing when it exists', () => {
    const dir = mkdtempSync(join(tmpdir(), 'roo-start-failure-'))
    dirs.push(dir)
    expect(
      describeStartFailure(new Error('Internal error'), {
        agentName: 'My Agent',
        workingDirectory: `~/${relative(homedir(), dir)}`,
      }),
    ).toStartWith('My Agent could not start.')
  })

  it('knows the Windows wording for a missing command', () => {
    const error = new Error(
      "ACP agent exited before initialize completed (exit=1, signal=null): 'x' is not recognized as an internal or external command,",
    )
    expect(describeStartFailure(error, { agentName: 'My Agent' })).toStartWith(
      'My Agent was not found',
    )
  })

  it('does not take a full disk for a usage limit', () => {
    expect(
      describeStartFailure(new Error('write failed: disk quota exceeded'), {
        agentName: 'My Agent',
      }),
    ).toStartWith('My Agent could not start.')
  })
})

describe('isAccountFailure', () => {
  it('knows the ways an agent refuses its account', () => {
    for (const message of [
      'You’ve hit your usage limit. Upgrade to Pro to continue.',
      'Your workspace is out of credits. Add credits to continue.',
      'You hit your spend cap set in your workspace.',
      'Your API key has reached its spend limit.',
      'Quota exceeded. Check your plan and billing details.',
      'To use Codex with your ChatGPT plan, upgrade to Plus: https://chatgpt.com/explore/plus.',
      'Authentication required',
      'Not logged in. Please run /login',
    ]) {
      expect(isAccountFailure(new Error(message))).toBe(true)
    }
    const cause = { detailCode: 'AUTH_REQUIRED' }
    expect(isAccountFailure(new Error('failed', { cause }))).toBe(true)
  })

  it('leaves other failures alone', () => {
    for (const error of [
      new Error('Selected model is at capacity. Please try a different model.'),
      new Error('stream disconnected before completion'),
      new Error('Disk quota exceeded'),
      undefined,
    ]) {
      expect(isAccountFailure(error)).toBe(false)
    }
  })
})

describe.skipIf(process.platform === 'win32')('a turn that fails', () => {
  it('says how to go on when the agent was signed out during the chat', async () => {
    expect(await turnErrors('turn:login')).toEqual([
      [],
      [
        'My Agent is signed out. Sign in to it in a terminal, then send your message again.',
      ],
    ])
  })

  it('keeps the message when something else could not sign in', async () => {
    expect(await turnErrors('turn:tool')).toEqual([
      [],
      ['GitHub authentication failed'],
    ])
  })
})

/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

/**
 * An agent that hangs while Roo sets its access mode, effort or model.
 *
 * The CLI of a saved chat is only started by the first of these settings, so
 * this is where one that hangs at start-up shows. They had no deadline and
 * ignored Stop: the hung process stayed the chat's agent, and every later
 * message waited behind it without an end.
 */

import { describe, expect, it } from 'bun:test'
import { join } from 'node:path'
import { ACP_SETUP_UNRESPONSIVE_MESSAGE } from '../../../../src/lib/agents/acp/acp-agent-runtime'

interface Message {
  outcome: string
  ms: number
  chunks: string[]
}

interface ProbeResult {
  a: Message
  b?: Message
  launchesBefore: number
  launches: number
  alive: number
  hungAlive: number
  requests: string[]
}

const probeScript = join(import.meta.dir, 'fixtures', 'start-hang-probe.ts')

async function probe(
  args: string[],
  env: Record<string, string> = {},
): Promise<ProbeResult> {
  const child = Bun.spawn([process.execPath, probeScript, ...args], {
    stdout: 'pipe',
    stderr: 'pipe',
    env: { ...process.env, ...env },
  })
  const killer = setTimeout(() => child.kill('SIGKILL'), 45_000)
  const [stdout, stderr] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ])
  clearTimeout(killer)
  await child.exited
  // The server logger also writes JSON lines to stdout.
  const line = stdout
    .split('\n')
    .findLast((entry) => entry.startsWith('{"probe"'))
  if (!line) throw new Error(`probe printed nothing: ${stderr.slice(-2000)}`)
  return (JSON.parse(line) as { probe: ProbeResult }).probe
}

describe('AcpAgentRuntime with an agent that hangs on its settings', () => {
  it.each([
    ['a saved chat whose agent hangs at start-up', 'saved', 'initialize'],
    ['a saved chat whose session does not load', 'saved', 'session/load'],
    ['a new chat whose access mode is not set', 'new', 'session/set_mode'],
    ['a chat whose running agent hangs', 'running', 'session/set_mode'],
  ])(
    'ends the agent on Stop and answers the next message: %s',
    async (_, chat, held) => {
      const result = await probe([chat, held, '1500'])
      expect(result.a.outcome).toBe('AbortError: Conversation stopped')
      expect(result.a.ms).toBeLessThan(4_000)
      expect(result.b?.outcome).toBe('ended')
      expect(result.b?.chunks.join(' ')).toMatch(/text:turn \d: done/)
      expect(result.hungAlive).toBe(0)
      expect(result.alive).toBe(1)
    },
    60_000,
  )

  it('keeps a running agent that is only slow to answer when Stop comes', async () => {
    const result = await probe(['running', 'session/set_mode:600', '200'])
    expect(result.a.outcome).toBe('AbortError: Conversation stopped')
    expect(result.b?.outcome).toBe('ended')
    expect(result.launches).toBe(result.launchesBefore)
  }, 60_000)

  it.each([
    ['saved', 'initialize'],
    ['new', 'session/set_mode'],
  ])(
    'restarts the agent of a %s chat that hangs in %s and answers',
    async (chat, held) => {
      const result = await probe([chat, held, '-', '1500'], {
        PROBE_SETUP_MS: '3000',
      })
      expect(result.a.outcome).toBe('ended')
      expect(result.a.chunks.join(' ')).toMatch(/text:turn \d: done/)
      expect(result.alive).toBe(1)
    },
    60_000,
  )

  it('reports an agent that keeps hanging and leaves none behind', async () => {
    const result = await probe(['saved', 'initialize', '-', '-'], {
      PROBE_SETUP_MS: '1500',
    })
    expect(result.a.outcome).toBe(
      `AcpAgentPreparationError: ${ACP_SETUP_UNRESPONSIVE_MESSAGE}`,
    )
    expect(result.launches - result.launchesBefore).toBe(3)
    expect(result.alive).toBe(0)
  }, 60_000)

  it('ends on Stop an agent that hangs while it is restarted during a reply', async () => {
    const result = await probe(
      ['new', 'initialize', 'restarted', '-', 'stuck,reply'],
      { PROBE_STALL_MS: '2000' },
    )
    expect(result.a.chunks).toContain('text:turn 1: working')
    expect(result.b?.outcome).toBe('ended')
    expect(result.b?.chunks).toContain('text:turn 2: done')
    expect(result.hungAlive).toBe(0)
    expect(result.alive).toBe(1)
  }, 60_000)
})

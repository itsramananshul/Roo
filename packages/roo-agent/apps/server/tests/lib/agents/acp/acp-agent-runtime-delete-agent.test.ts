/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

/**
 * Deleting an agent ends its work, whatever the agent does.
 *
 * These run the real AcpAgentRuntime against a fake ACP agent process, in a
 * child process (see fixtures/acp-runtime-probe.ts). Before the fix an agent
 * that ignored the cancel went on working after it was deleted, and the stall
 * watchdog started the deleted agent again.
 */

import { describe, expect, it } from 'bun:test'
import { join } from 'node:path'

interface ProbeResult {
  turns: Array<{ ended: boolean; ms: number; chunks: string[] }>
  requests: string[]
  launches: number
  alive: number
  orphans: number
  taskkills: string[]
  error?: string
}

const probeScript = join(import.meta.dir, 'fixtures', 'acp-runtime-probe.ts')

async function probe(
  scenario: string,
  plan: string,
  env: Record<string, string> = {},
): Promise<ProbeResult> {
  const child = Bun.spawn([process.execPath, probeScript, scenario, plan], {
    stdout: 'pipe',
    stderr: 'pipe',
    env: {
      ...process.env,
      PROBE_STALL_MS: '1500',
      PROBE_GRACE_MS: '500',
      // Longer than the wait between asking a process to quit and killing it.
      PROBE_SETTLE_MS: '3000',
      ...env,
    },
  })
  const killer = setTimeout(() => child.kill('SIGKILL'), 45_000)
  const [stdout, stderr] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ])
  clearTimeout(killer)
  await child.exited
  const line = stdout
    .trim()
    .split('\n')
    .findLast((entry) => entry.startsWith('{"turns"'))
  if (!line) throw new Error(`probe printed nothing: ${stderr.slice(-2000)}`)
  return JSON.parse(line) as ProbeResult
}

describe('deleting an agent', () => {
  it('ends a turn whose agent ignores the cancel, with all it started', async () => {
    const result = await probe('stuck,reply', 'delete', {
      PROBE_CHILD: '4321',
      PROBE_DELETE_MS: '15000',
    })
    expect(result.error).toBeUndefined()
    const [first] = result.turns
    // What it said before stays; the turn ends as stopped, not as an error.
    expect(first?.ended).toBe(true)
    expect(first?.chunks).toContain('text:turn 1: working')
    expect(first?.chunks.at(-1)).toBe('abort')
    expect(result.alive).toBe(0)
    expect(result.orphans).toBe(0)
  }, 60_000)

  it('never starts it again, not even for a message sent to it later', async () => {
    const result = await probe('silent,reply', 'delete')
    expect(result.error).toBeUndefined()
    expect(result.turns.map((turn) => turn.ended)).toEqual([true, true])
    expect(result.launches).toBe(1)
    expect(result.turns[1]?.chunks.join()).not.toContain('done')
  }, 60_000)

  it('stops one that is still starting', async () => {
    const result = await probe('reply', 'delete', { PROBE_INIT: 'hang' })
    expect(result.error).toBeUndefined()
    expect(result.turns.map((turn) => turn.ended)).toEqual([true, true])
    expect(result.launches).toBe(1)
    expect(result.alive).toBe(0)
  }, 60_000)

  it('stops one that is warming up for a new chat', async () => {
    const result = await probe('reply', 'delete-warm', { PROBE_INIT: 'hang' })
    expect(result.error).toBeUndefined()
    expect(result.launches).toBe(1)
    expect(result.alive).toBe(0)
  }, 60_000)
})

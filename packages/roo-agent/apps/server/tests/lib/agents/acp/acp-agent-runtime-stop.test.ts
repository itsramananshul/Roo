/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

/**
 * After Stop nothing of the agent may go on working.
 *
 * Claude Code acknowledges a cancel but keeps its background commands, and
 * starts itself again when one of them ends. These run the real
 * AcpAgentRuntime and the real acpx runtime against a fake agent process that
 * does the same (see fixtures/acp-runtime-probe.ts).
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
      // Long enough for the agent to start working by itself.
      PROBE_SETTLE_MS: '3500',
      PROBE_CHILD: `69.${Math.floor(Math.random() * 1e6)}`,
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
  // The server logger also writes JSON lines to stdout.
  const line = stdout
    .trim()
    .split('\n')
    .findLast((entry) => entry.startsWith('{"turns"'))
  if (!line) throw new Error(`probe printed nothing: ${stderr.slice(-2000)}`)
  return JSON.parse(line) as ProbeResult
}

describe('AcpAgentRuntime after Stop', () => {
  it('ends the agent with its background work', async () => {
    const result = await probe('background', 'stop-only')
    expect(result.error).toBeUndefined()
    expect(result.turns[0]?.ended).toBe(true)
    // The agent was asked to stop and did, before its process was ended.
    expect(result.requests).toContain('session/cancel')
    expect(result.requests).not.toContain('works-by-itself')
    expect(result.alive).toBe(0)
    expect(result.orphans).toBe(0)
  }, 60_000)

  it('resumes the session for a message sent right after Stop', async () => {
    const result = await probe('background,reply', 'stop')
    expect(result.error).toBeUndefined()
    expect(result.turns[1]?.chunks).toContain('text:turn 2: done')
    expect(result.requests).toContain('session/load')
    expect(result.requests).not.toContain('works-by-itself')
    // Only the new process is left, warm for the next message.
    expect(result.alive).toBe(1)
    expect(result.orphans).toBe(1)
  }, 60_000)

  it('keeps the agent and its background work on "steer now"', async () => {
    const result = await probe('background,reply', 'steer')
    expect(result.error).toBeUndefined()
    expect(result.turns[1]?.chunks).toContain('text:turn 2: done')
    expect(result.launches).toBe(1)
    expect(result.requests).toContain('works-by-itself')
  }, 60_000)

  it.skipIf(process.platform === 'win32')(
    'ends the whole process tree on Windows',
    async () => {
      const result = await probe('background', 'stop-only', {
        PROBE_WINDOWS: '1',
      })
      expect(result.taskkills).toEqual(['/T /F /PID <agent>'])
      expect(result.requests).not.toContain('works-by-itself')
      expect(result.alive).toBe(0)
    },
    60_000,
  )
})

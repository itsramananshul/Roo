/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

/**
 * The first message to a chat whose agent process is gone (Roo restarted, the
 * process was closed to make room, or the access mode changed).
 *
 * These run the real AcpAgentRuntime and the real acpx runtime against a fake
 * ACP agent process, in a child process (see fixtures/acp-runtime-probe.ts).
 * Before the fix acpx started the agent once for the mode, once for the effort
 * and once more for the message, so the user waited for three start-ups.
 */

import { describe, expect, it } from 'bun:test'
import { join } from 'node:path'

interface ProbeResult {
  turns: Array<{ ended: boolean; ms: number; chunks: string[] }>
  requests: string[]
  promptModes: string[]
  ranOn: string[]
  launches: number
  alive: number
  error?: string
}

const probeScript = join(import.meta.dir, 'fixtures', 'acp-runtime-probe.ts')

async function probe(
  plan: string,
  env: Record<string, string> = {},
): Promise<ProbeResult> {
  const child = Bun.spawn([process.execPath, probeScript, 'reply', plan], {
    env: { ...process.env, ...env },
    stdout: 'pipe',
    stderr: 'pipe',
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

describe('the first message after the agent process went away', () => {
  it('starts the agent once, with the mode, model and effort', async () => {
    const result = await probe('resume')
    expect(result.error).toBeUndefined()
    expect(result.turns.map((turn) => turn.chunks.at(-1))).toEqual([
      'finish',
      'finish',
    ])
    expect(result.launches).toBe(2)
    expect(result.requests.filter((m) => m === 'session/load')).toHaveLength(1)
    // The process that got the message is the one that got the settings.
    expect(result.promptModes).toEqual(['unattended', 'unattended'])
    expect(result.ranOn).toEqual(['big-model/high', 'big-model/high'])
  }, 60_000)

  it('starts the agent once when mode, model and effort changed', async () => {
    const result = await probe('resume-changed')
    expect(result.error).toBeUndefined()
    expect(result.turns.map((turn) => turn.chunks.at(-1))).toEqual([
      'finish',
      'finish',
    ])
    expect(result.launches).toBe(2)
    expect(result.promptModes).toEqual(['own', 'unattended'])
    expect(result.ranOn).toEqual(['default-model/medium', 'big-model/high'])
  }, 60_000)

  it('does not leave the agent running after a Stop during its start', async () => {
    const result = await probe('resume-stop', {
      PROBE_INIT: 'slow:800',
      PROBE_IDLE_MS: '300',
      PROBE_SETTLE_MS: '4000',
    })
    expect(result.error).toBeUndefined()
    expect(result.turns[1]?.ended).toBe(true)
    expect(result.turns[1]?.ms).toBeLessThan(800)
    // Ended before it had started up, so it never got to log anything.
    expect(result.launches).toBe(1)
    expect(result.alive).toBe(0)
  }, 60_000)
})

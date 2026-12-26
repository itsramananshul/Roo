/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

/**
 * A deleted chat with a CLI agent must not stay on disk.
 *
 * acpx saves every message of a session in a file and never deletes one, not
 * even when it is told to discard the session. These run the real runtime and
 * the real acpx against a fake agent process; see fixtures/acp-delete-probe.ts.
 */

import { describe, expect, it } from 'bun:test'
import { join } from 'node:path'

interface Counts {
  deleted: number
  kept: number
}

interface ProbeResult {
  /** Files holding the text of the deleted and of the kept chat. */
  before: Counts
  after: Counts
  later: Counts
  /** Agent processes still running at the end. */
  alive: number
}

const probeScript = join(import.meta.dir, 'fixtures', 'acp-delete-probe.ts')

async function probe(plan: string, close = 'yes'): Promise<ProbeResult> {
  const child = Bun.spawn([process.execPath, probeScript, plan], {
    stdout: 'pipe',
    stderr: 'pipe',
    env: { ...process.env, PROBE_CLOSE: close },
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
    .findLast((entry) => entry.startsWith('{"before"'))
  if (!line) throw new Error(`probe printed nothing: ${stderr.slice(-2000)}`)
  return JSON.parse(line) as ProbeResult
}

describe('AcpAgentRuntime.deleteConversation', () => {
  it('removes the saved text of a chat whose agent is running', async () => {
    expect(await probe('live')).toEqual({
      before: { deleted: 1, kept: 1 },
      after: { deleted: 0, kept: 1 },
      later: { deleted: 0, kept: 1 },
      alive: 1,
    })
  }, 60_000)

  it('removes it for an agent without session/close', async () => {
    const result = await probe('live', 'no')
    expect(result.later).toEqual({ deleted: 0, kept: 1 })
    expect(result.alive).toBe(1)
  }, 60_000)

  it('removes it after a restart, without starting the agent', async () => {
    const result = await probe('restart')
    expect(result.later).toEqual({ deleted: 0, kept: 1 })
    expect(result.alive).toBe(0)
  }, 60_000)

  it('removes what each agent of the chat saved', async () => {
    const result = await probe('two-agents')
    expect(result.before.deleted).toBe(2)
    expect(result.later).toEqual({ deleted: 0, kept: 1 })
    expect(result.alive).toBe(1)
  }, 60_000)

  it('removes it while the agent hangs at start-up', async () => {
    const result = await probe('starting')
    expect(result.later).toEqual({ deleted: 0, kept: 1 })
    expect(result.alive).toBe(0)
  }, 60_000)
})

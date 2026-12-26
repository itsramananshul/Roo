/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

/**
 * An agent CLI may keep the account it started with in memory. After it says
 * that this account reached its limit or is signed out, the next message must
 * run on the account the user signed in to meanwhile.
 *
 * Runs the real AcpAgentRuntime and acpx against a fake agent process; see
 * fixtures/acp-runtime-probe.ts.
 */

import { describe, expect, it } from 'bun:test'
import { join } from 'node:path'

interface ProbeResult {
  turns: Array<{ ended: boolean; chunks: string[] }>
  requests: string[]
  promptTexts: string[]
  launches: number
  error?: string
}

/** Three turns of one chat; the user signs in to B after the first. */
async function switchAccount(scenario: string): Promise<ProbeResult> {
  const child = Bun.spawn(
    [
      process.execPath,
      join(import.meta.dir, 'fixtures', 'acp-runtime-probe.ts'),
      scenario,
      'switch-account',
    ],
    { stdout: 'pipe', stderr: 'pipe' },
  )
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

describe('AcpAgentRuntime after the user signs in to another account', () => {
  for (const [scenario, message] of [
    ['limit', "You've hit your usage limit."],
    ['signed-out', 'Authentication required'],
  ] as const) {
    it(`answers the next message on the new account (${scenario})`, async () => {
      const result = await switchAccount(scenario)
      expect(result.error).toBeUndefined()
      const [first, second, third] = result.turns
      expect(first?.chunks).toContain(`error:${message}`)
      expect(second?.chunks).toContain('text:answered by B')
      expect(third?.chunks).toContain('text:answered by B')
      // One new process. It resumed the chat and got the refused message again.
      expect(result.launches).toBe(2)
      expect(result.requests).toContain('session/load')
      expect(result.promptTexts[1]).toContain('one')
      expect(result.promptTexts[1]).toContain('two')
      expect(result.promptTexts[2]).not.toContain('two')
    }, 60_000)
  }

  it('keeps the process after a failure that is not about the account', async () => {
    const result = await switchAccount('overloaded')
    expect(result.error).toBeUndefined()
    expect(result.turns).toHaveLength(3)
    expect(result.launches).toBe(1)
  }, 60_000)
})

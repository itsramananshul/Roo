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

/** One turn per listed scenario on account A, then two on account B. */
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
    ['usage-limit', "You've hit your usage limit."],
    [
      'signed-out',
      'Fake is signed out. Sign in to it in a terminal, then send your message again.',
    ],
  ] as const) {
    it(`answers the next message on the new account (${scenario})`, async () => {
      const result = await switchAccount(`reply,${scenario}`)
      expect(result.error).toBeUndefined()
      const [first, second, third, fourth] = result.turns
      expect(first?.chunks).toContain('text:turn 1: done')
      expect(second?.chunks).toContain(`error:${message}`)
      expect(third?.chunks).toContain('text:answered by B')
      expect(fourth?.chunks).toContain('text:answered by B')
      // One new process, which resumed the chat.
      expect(result.launches).toBe(2)
      expect(result.requests).toContain('session/load')
      expect(result.promptTexts[2]).toContain('three')
      expect(result.promptTexts[2]).not.toContain('one')
    }, 60_000)

    it(`does so when the first message was refused (${scenario})`, async () => {
      const result = await switchAccount(scenario)
      expect(result.error).toBeUndefined()
      const [first, second, third] = result.turns
      expect(first?.chunks).toContain(`error:${message}`)
      expect(second?.chunks).toContain('text:answered by B')
      expect(third?.chunks).toContain('text:answered by B')
      // The warm-up in between started nothing on the old account.
      expect(result.launches).toBe(2)
      expect(result.promptTexts[1]).toContain('one')
      expect(result.promptTexts[1]).toContain('two')
      expect(result.promptTexts[2]).not.toContain('two')
    }, 60_000)
  }

  it('keeps the process after a failure that is not about the account', async () => {
    const result = await switchAccount('reply,overloaded')
    expect(result.error).toBeUndefined()
    expect(result.turns).toHaveLength(4)
    expect(result.turns[1]?.chunks.join()).toContain('at capacity')
    expect(result.launches).toBe(1)
  }, 60_000)
})

/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { describe, expect, it } from 'bun:test'
import { join } from 'node:path'

interface ProbeResult {
  first: string
  replies: Array<{
    agentId: string
    conversationId: string
    text: string
  }>
}

async function probe(): Promise<ProbeResult> {
  const child = Bun.spawn(
    [
      process.execPath,
      join(import.meta.dir, 'fixtures', 'background-reply-probe.ts'),
    ],
    { stdout: 'pipe', stderr: 'pipe' },
  )
  const killer = setTimeout(() => child.kill('SIGKILL'), 45_000)
  const [stdout, stderr] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ])
  clearTimeout(killer)
  const line = stdout
    .split('\n')
    .findLast((entry) => entry.startsWith('{"first"'))
  if (!line) throw new Error(`probe printed nothing: ${stderr.slice(-2000)}`)
  return JSON.parse(line) as ProbeResult
}

describe('an ACP background reply after the turn ends', () => {
  it('is reported for the chat instead of being lost', async () => {
    const result = await probe()

    expect(result.first).toBe('turn 1: first')
    expect(result.replies).toEqual([
      {
        agentId: 'fake',
        conversationId: 'c1',
        text: 'turn 1: finished later',
      },
    ])
  }, 60_000)
})

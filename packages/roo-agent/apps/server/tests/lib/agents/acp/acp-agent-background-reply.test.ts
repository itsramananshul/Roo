/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { describe, expect, it } from 'bun:test'
import { join } from 'node:path'
import type { AcpBackgroundReply } from '../../../../src/lib/agents/acp/background-replies'

interface ProbeResult {
  turns: string[]
  replies: AcpBackgroundReply[]
}

async function probe(
  then: 'wait' | 'next' | 'delete',
  late?: string,
): Promise<ProbeResult> {
  const child = Bun.spawn(
    [
      process.execPath,
      join(import.meta.dir, 'fixtures', 'background-reply-probe.ts'),
    ],
    {
      stdout: 'pipe',
      stderr: 'pipe',
      env: {
        ...process.env,
        PROBE_THEN: then,
        ...(late && { PROBE_LATE: late }),
      },
    },
  )
  const killer = setTimeout(() => child.kill('SIGKILL'), 45_000)
  const [stdout, stderr] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ])
  clearTimeout(killer)
  const line = stdout
    .split('\n')
    .findLast((entry) => entry.startsWith('{"turns"'))
  if (!line) throw new Error(`probe printed nothing: ${stderr.slice(-2000)}`)
  return JSON.parse(line) as ProbeResult
}

const pieces = (text: string) => text.match(/later \d/g) ?? []
const ALL = [1, 2, 3, 4, 5, 6].map((piece) => `later ${piece}`)

describe('an ACP background reply after the turn ends', () => {
  // Mostly waiting, so side by side.
  it.concurrent('is reported once and whole, however slowly it is written', async () => {
    const { turns, replies } = await probe('wait')

    expect(turns).toEqual(['turn 1: first'])
    expect(replies).toHaveLength(1)
    expect(replies[0]).toMatchObject({ agentId: 'fake', conversationId: 'c1' })
    expect(pieces(replies[0]?.text ?? '')).toEqual(ALL)
  }, 60_000)

  it.concurrent('loses and repeats nothing when the next message is sent meanwhile', async () => {
    const { turns, replies } = await probe('next')

    const late = replies.at(-1)?.text ?? ''
    expect(new Set(replies.map(({ replyId }) => replyId)).size).toBe(1)
    expect(late).not.toContain('turn 2')
    expect(turns[1]).toContain('turn 2: done')
    expect(pieces(late).length).toBeGreaterThan(0)
    // A piece that came during the second turn is part of that turn.
    expect([...pieces(late), ...pieces(turns[1] ?? '')]).toEqual(
      ALL.slice(0, pieces(late).length + pieces(turns[1] ?? '').length),
    )
  }, 60_000)

  // acpx cuts each text in its own record at 8,000 characters.
  it.concurrent('is whole after a long first reply', async () => {
    const { replies } = await probe('wait', '1300:2:8500')
    expect(replies).toHaveLength(1)
    expect(replies[0]?.text).toBe('turn 1: later 1. turn 1: later 2.')
  }, 60_000)

  it.concurrent('is whole when it is long itself', async () => {
    const { replies } = await probe('wait', '1300:2:0:12000')
    const long = 'x'.repeat(12_000)
    expect(replies).toHaveLength(1)
    expect(replies[0]?.text).toBe(
      `turn 1: later 1. ${long}turn 1: later 2. ${long}`,
    )
  }, 60_000)

  it.concurrent('is not reported for a chat that was deleted', async () => {
    const { replies } = await probe('delete')
    expect(replies).toEqual([])
  }, 60_000)
})

/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

/**
 * An agent's adapter outlives the CLI it runs. When the CLI crashed or was
 * killed, the adapter refused every later message, and Roo kept using it: the
 * chat stayed broken until Roo was restarted.
 */

import { describe, expect, it } from 'bun:test'
import { join } from 'node:path'

interface ProbeResult {
  replies: string[]
  /** The prompts that reached a working CLI. */
  prompts: Array<{ sessionId: string; text: string }>
}

async function probe(...args: string[]): Promise<ProbeResult> {
  const child = Bun.spawn(
    [
      process.execPath,
      join(import.meta.dir, 'fixtures', 'lost-session-probe.ts'),
      ...args,
    ],
    { stdout: 'pipe', stderr: 'pipe', timeout: 45_000 },
  )
  const [stdout, stderr] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ])
  // The server logger also writes JSON lines to stdout.
  const line = stdout
    .split('\n')
    .findLast((entry) => entry.startsWith('{"replies"'))
  if (!line) throw new Error(`probe printed nothing: ${stderr.slice(-2000)}`)
  return JSON.parse(line) as ProbeResult
}

describe('AcpAgentRuntime with an agent whose CLI died', () => {
  // Full access notices while it sets the mode, Auto only with the message.
  for (const mode of ['full', 'auto']) {
    for (const answer of ['unknown', 'ended']) {
      it(`resumes the chat in a new process (${mode}, ${answer})`, async () => {
        const result = await probe(answer, mode, 'once')

        expect(result.replies).toEqual(['done', 'done', 'done'])
        // The same session, so the new process is not told the chat again.
        const [first, second] = result.prompts
        expect(second?.sessionId).toBe(first?.sessionId)
        expect(second?.text).toContain('second question')
        expect(second?.text).not.toContain('first question')
      }, 60_000)
    }

    it(`tells a new process the whole chat when none was resumed (${mode})`, async () => {
      const result = await probe('unknown', mode, 'warm')

      expect(result.replies).toEqual(['done', 'done', 'done'])
      expect(result.prompts[0]?.text).toContain('earlier question')
      expect(result.prompts[0]?.text).toContain('first question')
    }, 60_000)
  }

  it('gives up when the new process loses the session as well', async () => {
    const result = await probe('unknown', 'auto', 'always')

    for (const reply of result.replies) expect(reply).toStartWith('error: ')
    expect(result.prompts).toEqual([])
  }, 60_000)
})

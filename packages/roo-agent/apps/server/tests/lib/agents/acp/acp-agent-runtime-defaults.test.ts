/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

/**
 * Going back to the agent's own model or effort in a chat that used another.
 *
 * These run the real AcpAgentRuntime and the real acpx runtime against a fake
 * ACP agent process, in a child process (see fixtures/acp-runtime-probe.ts).
 * Before the fix the chat went on with the model or effort picked earlier.
 */

import { describe, expect, it } from 'bun:test'
import { join } from 'node:path'

interface ProbeResult {
  turns: Array<{ ended: boolean; chunks: string[] }>
  requests: string[]
  promptTexts: string[]
  /** `model/effort` the agent ran each prompt on. */
  ranOn: string[]
  error?: string
}

const probeScript = join(import.meta.dir, 'fixtures', 'acp-runtime-probe.ts')

async function probe(plan: string): Promise<ProbeResult> {
  const child = Bun.spawn([process.execPath, probeScript, 'reply', plan], {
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

describe('going back to the agent default', () => {
  it('runs on the default model again, with the chat so far', async () => {
    const result = await probe('drop-model')
    expect(result.error).toBeUndefined()
    expect(result.turns.map((turn) => turn.chunks.at(-1))).toEqual(
      Array(4).fill('finish'),
    )
    expect(result.ranOn).toEqual([
      'default-model/medium',
      'big-model/medium',
      'default-model/medium',
      'default-model/medium',
    ])
    // A resumed agent goes on with the model it last used, so the message
    // after the change starts a new session, once, and gets the earlier ones.
    expect(
      result.requests.filter((method) => method === 'session/new'),
    ).toHaveLength(2)
    expect(result.promptTexts[2]).toContain('one')
    expect(result.promptTexts[2]).toContain('two')
    expect(result.promptTexts[3]).not.toContain('one')
  }, 60_000)

  it('drops an effort removed while the agent was not running', async () => {
    const result = await probe('drop-effort')
    expect(result.error).toBeUndefined()
    expect(result.ranOn).toEqual(['default-model/high', 'default-model/medium'])
    expect(result.promptTexts[1]).toContain('one')
  }, 60_000)

  it('drops an effort removed while the agent is still running', async () => {
    const result = await probe('drop-effort-live')
    expect(result.error).toBeUndefined()
    expect(result.turns.map((turn) => turn.chunks.at(-1))).toEqual(
      Array(2).fill('finish'),
    )
    expect(result.ranOn).toEqual(['default-model/high', 'default-model/medium'])
    expect(result.promptTexts[1]).toContain('one')
  }, 60_000)
})

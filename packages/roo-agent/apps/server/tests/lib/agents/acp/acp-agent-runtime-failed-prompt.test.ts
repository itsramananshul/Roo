/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

/**
 * What an agent is given after the message that carried the earlier chat
 * failed. These run the real AcpAgentRuntime and the real acpx runtime against
 * a fake ACP agent process (see fixtures/failed-prompt-probe.ts).
 */

import { describe, expect, it } from 'bun:test'
import { join } from 'node:path'

interface ProbeResult {
  turns: string[]
  prompts: string[]
  sessions: number
}

async function probe(
  scenario: string,
  ...messages: string[]
): Promise<ProbeResult> {
  const child = Bun.spawn(
    [
      process.execPath,
      join(import.meta.dir, 'fixtures', 'failed-prompt-probe.ts'),
      scenario,
      ...messages,
    ],
    { stdout: 'pipe', stderr: 'pipe' },
  )
  const killer = setTimeout(() => child.kill('SIGKILL'), 45_000)
  const [stdout, stderr] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ])
  clearTimeout(killer)
  // The server logger also writes JSON lines to stdout.
  const line = stdout
    .split('\n')
    .findLast((entry) => entry.startsWith('{"turns"'))
  if (!line) throw new Error(`probe printed nothing: ${stderr.slice(-2000)}`)
  return JSON.parse(line) as ProbeResult
}

const QUESTION = 'What is my dog called?'

describe('after the message that carried the earlier chat failed', () => {
  it('gives the agent the earlier chat with the next message', async () => {
    const result = await probe('limit:0,reply', 'Hello', QUESTION, 'Thanks')

    expect(result.turns).toEqual(['failed', 'answered', 'answered'])
    expect(result.prompts[1]).toContain('User: My dog is called Biscuit.')
    expect(result.prompts[1]).toContain('Assistant: Nice name.')
    expect(result.prompts[1]).toContain('User: Hello')
    expect(result.prompts[1]).toContain(QUESTION)
    // A new session, so a repeated failure does not pile the chat up in one.
    expect(result.sessions).toBe(2)
    expect(result.prompts[2]).not.toContain('Biscuit')
  }, 60_000)

  it('does so after a restart too', async () => {
    const result = await probe('limit:0,reply', 'Hello', 'restart', QUESTION)

    expect(result.turns).toEqual(['failed', 'answered'])
    expect(result.prompts[1]).toContain('User: My dog is called Biscuit.')
  }, 60_000)

  it('does not send a message again that was too long for the agent', async () => {
    const result = await probe('limit:250000', 'long:300000', QUESTION)

    expect(result.turns).toEqual(['failed', 'answered'])
    expect(result.prompts[1]).toContain('User: My dog is called Biscuit.')
    expect(result.prompts[1]).toContain('Assistant: Nice name.')
    expect(result.prompts[1]).toContain(QUESTION)
  }, 60_000)

  it('gets through to an agent that accepts little text', async () => {
    const result = await probe(
      'limit:20000',
      'long:30000',
      'long:18000',
      'long:17000',
      QUESTION,
    )

    expect(result.turns).toEqual(['failed', 'failed', 'failed', 'answered'])
    expect(result.prompts.at(-1)).toContain('User: My dog is called Biscuit.')
  }, 60_000)

  it('sends only the new message when the agent had begun to answer', async () => {
    const result = await probe('exit,reply', 'Hello', QUESTION)

    expect(result.turns).toEqual(['failed', 'answered'])
    expect(result.prompts[1]).toContain(QUESTION)
    expect(result.prompts[1]).not.toContain('Biscuit')
    expect(result.sessions).toBe(1)
  }, 60_000)
})

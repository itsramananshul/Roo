/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { describe, expect, it } from 'bun:test'
import { join } from 'node:path'
import { describeTurnFailure } from '../../../../src/lib/agents/acp/turn-failure'

/** The error a turn ends with when the agent answered with `data`. */
function agentError(data: unknown, message = 'Internal error') {
  return Object.assign(new Error(message), {
    cause: { message, code: 'RUNTIME', acp: { code: -32603, message, data } },
  })
}

describe('describeTurnFailure', () => {
  it('keeps a message that already says what went wrong', () => {
    const message = 'Internal error: Usage credits are required.'
    expect(describeTurnFailure(agentError({ details: 'x' }, message))).toBe(
      message,
    )
  })

  it('takes the reason from the data of a bare error', () => {
    for (const data of [
      'Overloaded',
      { details: 'Overloaded' },
      { detail: 'Overloaded' },
      { message: 'Overloaded' },
      { error: { type: 'server_error', message: 'Overloaded' } },
      { details: '{"detail":"Overloaded"}' },
      { details: '{"error":{"message":"Overloaded"}}' },
    ]) {
      expect(describeTurnFailure(agentError(data))).toBe('Overloaded')
    }
    expect(
      describeTurnFailure(agentError({ details: 'x' }, 'Invalid params')),
    ).toBe('x')
  })

  it('keeps the bare message when no reason was given', () => {
    for (const data of [undefined, null, {}, { details: ' ' }, [1], 5]) {
      expect(describeTurnFailure(agentError(data))).toBe('Internal error')
    }
    expect(describeTurnFailure(new Error('Internal error'))).toBe(
      'Internal error',
    )
  })

  it('shows the text of a provider answer that came as JSON', () => {
    expect(
      describeTurnFailure(
        new Error('{"detail":"The model is not supported."}'),
      ),
    ).toBe('The model is not supported.')
    expect(describeTurnFailure(new Error('{"code":7}'))).toBe('{"code":7}')
  })
})

/**
 * Runs one turn of the real AcpAgentRuntime and the real acpx runtime against
 * the fake agent, in a process of its own (see fixtures/acp-runtime-probe.ts).
 * Returns the errors shown in the chat and everything else, the log included.
 */
async function failedTurn(scenario: string) {
  const probe = join(import.meta.dir, 'fixtures', 'acp-runtime-probe.ts')
  const child = Bun.spawn([process.execPath, probe, scenario, 'one'], {
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const killer = setTimeout(() => child.kill('SIGKILL'), 45_000)
  const [stdout, stderr] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ])
  clearTimeout(killer)
  const lines = stdout.split('\n')
  const report = lines.findLast((line) => line.startsWith('{"turns"'))
  if (!report) throw new Error(`probe printed nothing: ${stderr.slice(-2000)}`)
  const chunks: string[] = JSON.parse(report).turns[0].chunks
  return {
    errors: chunks.filter((chunk) => chunk.startsWith('error:')),
    log: lines.filter((line) => line !== report).join('\n') + stderr,
  }
}

describe('a turn the agent answers with a bare "Internal error"', () => {
  it('shows the reason from the data, and keeps it out of the log', async () => {
    const { errors, log } = await failedTurn('fail-details')
    const reason = 'Input exceeds the maximum length of 1048576 characters.'
    expect(errors).toEqual([`error:${reason}`])
    expect(log).toContain('Its own words are left out of the log.')
    expect(log).not.toContain(reason)
  }, 60_000)
})

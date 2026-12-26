/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

/**
 * The agent CLI's own permission mode must follow the chat's access mode in
 * the process that runs the prompt, also when that process resumes a session.
 *
 * These run the real AcpAgentRuntime and the real acpx runtime against a fake
 * ACP agent process, in a child process (see fixtures/acp-runtime-probe.ts).
 * They also guard patches/acpx@0.19.3.patch: without it a resumed session
 * starts in whatever mode the CLI picks.
 */

import { describe, expect, it } from 'bun:test'
import { join } from 'node:path'

interface ProbeResult {
  turns: Array<{ ended: boolean; chunks: string[] }>
  requests: string[]
  promptTexts: string[]
  /** The mode the CLI was in when each prompt reached it. */
  promptModes: string[]
  error?: string
}

const probeScript = join(import.meta.dir, 'fixtures', 'acp-runtime-probe.ts')

/** Claude Code's adapter: a resumed session keeps its last prompt's mode. */
const CLAUDE = { PROBE_AGENT: 'claude', PROBE_MODES: 'restore' }
/** A custom agent that starts every process in its own mode. */
const CUSTOM = { PROBE_AGENT: 'custom', PROBE_MODES: 'forget' }

async function probe(
  steps: string,
  env: Record<string, string>,
): Promise<ProbeResult> {
  const child = Bun.spawn(
    [process.execPath, probeScript, 'reply', `modes:${steps}`],
    { stdout: 'pipe', stderr: 'pipe', env: { ...process.env, ...env } },
  )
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
  const result = JSON.parse(line) as ProbeResult
  expect(result.error).toBeUndefined()
  for (const [index, turn] of result.turns.entries()) {
    expect(turn.chunks).toContain(`text:turn ${index + 1}: done`)
  }
  return result
}

describe('the permission mode of an agent CLI', () => {
  it('leaves Claude Code unattended no longer than Full access lasts', async () => {
    const result = await probe('full,manual,restart,auto', CLAUDE)
    expect(result.promptModes).toEqual([
      'bypassPermissions',
      'default',
      'default',
    ])
    // It is still the same Claude Code session, with all it knows.
    expect(result.requests.filter((r) => r === 'session/new')).toHaveLength(1)
  }, 60_000)

  it('puts Claude Code in its unattended mode when access widens', async () => {
    const result = await probe('manual,full,manual,full', CLAUDE)
    expect(result.promptModes).toEqual([
      'own',
      'bypassPermissions',
      'default',
      'bypassPermissions',
    ])
    expect(result.requests.filter((r) => r === 'session/new')).toHaveLength(1)
  }, 60_000)

  it('leaves Claude Code in its own mode when access was never full', async () => {
    const result = await probe('manual,auto,restart,auto', CLAUDE)
    expect(result.promptModes).toEqual(['own', 'own', 'own'])
    expect(result.requests).not.toContain('session/set_mode')
  }, 60_000)

  it('ends the unattended mode an earlier version of Roo left behind', async () => {
    const result = await probe('full,forget-saved-mode,manual', CLAUDE)
    expect(result.promptModes).toEqual(['bypassPermissions', 'default'])
  }, 60_000)

  it('keeps a custom agent unattended after Roo restarts', async () => {
    const result = await probe('manual,full,restart,full', CUSTOM)
    expect(result.promptModes).toEqual(['own', 'unattended', 'unattended'])
  }, 60_000)

  it('starts a custom agent afresh, with the chat, when Full access ends', async () => {
    // Roo cannot know what a custom agent calls its own default mode.
    const result = await probe('full,manual', {
      ...CUSTOM,
      PROBE_MODES: 'restore',
    })
    expect(result.promptModes).toEqual(['unattended', 'own'])
    expect(result.requests.filter((r) => r === 'session/new')).toHaveLength(2)
    expect(result.promptTexts[1]).toContain('message 1')
    expect(result.promptTexts[1]).toContain('answer 1')
    expect(result.promptTexts[1]).toContain('message 2')
  }, 60_000)
})

/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

/**
 * An ACP agent that is alive but stuck must not hold a turn forever.
 *
 * These run the real AcpAgentRuntime and the real acpx runtime against a fake
 * ACP agent process (fixtures/fake-acp-agent.ts), in a child process (see
 * fixtures/acp-runtime-probe.ts). Before the fix:
 * - an agent that ignored session/cancel kept a "steer now" turn running
 *   forever, and after Stop the conversation's next message never reached
 *   the agent (acpx queued it behind the stuck prompt);
 * - an agent that went silent left the turn running until the user steered.
 * - a CLI that never answered ACP initialize held the turn forever, and one
 *   abandoned by Stop while starting stayed alive.
 */

import { describe, expect, it } from 'bun:test'
import { join } from 'node:path'
import {
  ACP_SETUP_UNRESPONSIVE_MESSAGE,
  ACP_STALL_CONTINUE_MESSAGE,
  ACP_UNRESPONSIVE_MESSAGE,
} from '../../../../src/lib/agents/acp/acp-agent-runtime'

interface ProbeResult {
  turns: Array<{ ended: boolean; ms: number; chunks: string[] }>
  requests: string[]
  /** Instructions given with each session new/load. */
  systemPrompts: string[]
  /** For each session new/load, whether the agent may keep a transcript. */
  transcripts: boolean[]
  promptTexts: string[]
  /** Agent processes started, and how many were still alive at the end. */
  launches: number
  alive: number
  /** Child processes of the agents still running at the end. */
  orphans: number
  /** Session files left in the state directory. */
  savedFiles: number
  /** Calls of the Windows stand-in for taskkill. */
  taskkills: string[]
  error?: string
}

const probeScript = join(import.meta.dir, 'fixtures', 'acp-runtime-probe.ts')

/** Runs the probe; a probe that itself hangs is killed and fails the test. */
async function probe(
  scenario: string,
  plan: string,
  env: Record<string, string> = {},
): Promise<ProbeResult> {
  const child = Bun.spawn([process.execPath, probeScript, scenario, plan], {
    stdout: 'pipe',
    stderr: 'pipe',
    env: { ...process.env, ...env },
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

describe('AcpAgentRuntime with an agent that stops responding', () => {
  it('ends a "steer now" turn whose agent ignores the cancel, and runs the next turn', async () => {
    const result = await probe('stuck,reply', 'steer', {
      PROBE_GRACE_MS: '500',
    })
    expect(result.error).toBeUndefined()
    const [first, second] = result.turns
    expect(first?.ended).toBe(true)
    expect(first?.chunks).toContain('text:turn 1: working')
    expect(first?.chunks.at(-1)).toBe('abort')
    expect(first?.chunks.some((chunk) => chunk.startsWith('error:'))).toBe(
      false,
    )
    expect(second?.ended).toBe(true)
    expect(second?.chunks).toContain('text:turn 2: done')
    // The restarted agent resumed the saved session instead of a blank one.
    expect(result.requests).toContain('session/load')
  }, 60_000)

  it('delivers the next message after Stop on an agent that ignores the cancel', async () => {
    const result = await probe('stuck,reply', 'stop', {
      PROBE_GRACE_MS: '500',
    })
    expect(result.error).toBeUndefined()
    const second = result.turns[1]
    expect(second?.ended).toBe(true)
    expect(second?.chunks).toContain('text:turn 2: done')
  }, 60_000)

  it('nudges a silent agent and continues the same turn', async () => {
    // acpx drains session updates for a moment after a reply, so the stall
    // window stays above that drain.
    const result = await probe('silent,reply', 'one', {
      PROBE_STALL_MS: '1500',
      PROBE_GRACE_MS: '3000',
    })
    expect(result.error).toBeUndefined()
    const [turn] = result.turns
    expect(turn?.ended).toBe(true)
    expect(turn?.chunks).toContain('text:turn 2: done')
    expect(turn?.chunks.filter((chunk) => chunk === 'finish')).toHaveLength(1)
    expect(turn?.chunks).not.toContain('abort')
    expect(turn?.chunks.some((chunk) => chunk.startsWith('error:'))).toBe(false)
    // Cancelled once, then prompted again on the same process.
    expect(result.requests.filter((m) => m === 'session/cancel')).toHaveLength(
      1,
    )
    expect(result.requests.filter((m) => m === 'initialize')).toHaveLength(1)
    expect(ACP_STALL_CONTINUE_MESSAGE).toContain('Continue the task')
  }, 60_000)

  it('nudges an agent that goes silent after a late update to a finished step', async () => {
    const result = await probe('late-update,reply', 'one', {
      PROBE_STALL_MS: '1500',
      PROBE_GRACE_MS: '3000',
    })
    expect(result.error).toBeUndefined()
    const [turn] = result.turns
    expect(turn?.ended).toBe(true)
    // The late update did not open the finished step again, which would also
    // have counted as a tool that is still running.
    expect(
      turn?.chunks.filter((chunk) => chunk === 'tool-input-start'),
    ).toHaveLength(1)
    expect(turn?.chunks).toContain('text:turn 2: done')
    expect(result.requests.filter((m) => m === 'session/cancel')).toHaveLength(
      1,
    )
  }, 60_000)

  it('restarts a stalled agent that ignores the nudge and resumes it', async () => {
    const result = await probe('stuck,reply', 'one', {
      PROBE_STALL_MS: '1500',
      PROBE_GRACE_MS: '500',
    })
    expect(result.error).toBeUndefined()
    const [turn] = result.turns
    expect(turn?.ended).toBe(true)
    expect(turn?.chunks).toContain('text:turn 1: working')
    expect(turn?.chunks).toContain('text:turn 2: done')
    expect(turn?.chunks.some((chunk) => chunk.startsWith('error:'))).toBe(false)
    expect(result.requests).toContain('session/load')
  }, 60_000)

  it('ends the turn with an error when the agent never recovers', async () => {
    const result = await probe('silent', 'one', {
      PROBE_STALL_MS: '300',
      PROBE_GRACE_MS: '2000',
    })
    expect(result.error).toBeUndefined()
    const [turn] = result.turns
    expect(turn?.ended).toBe(true)
    expect(turn?.chunks).toContain(`error:${ACP_UNRESPONSIVE_MESSAGE}`)
  }, 60_000)

  it('never nudges while a tool call the agent reported is still running', async () => {
    const result = await probe('tool,reply', 'watch', {
      PROBE_STALL_MS: '300',
      PROBE_GRACE_MS: '2000',
      PROBE_WATCH_MS: '2000',
    })
    expect(result.error).toBeUndefined()
    const [turn] = result.turns
    expect(turn?.ended).toBe(true)
    // Only the user's own abort at 2 s cancelled it; no second prompt.
    expect(result.requests.filter((m) => m === 'session/prompt')).toHaveLength(
      1,
    )
    expect(turn?.ms).toBeGreaterThanOrEqual(2_000)
  }, 60_000)
})

describe('AcpAgentRuntime with an agent CLI that hangs while starting', () => {
  it('kills a CLI stopped while it hangs in initialize, with its children', async () => {
    const result = await probe('reply', 'stop-setup', {
      PROBE_INIT: 'hang',
      PROBE_CHILD: `68.${Math.floor(Math.random() * 1e6)}`,
    })
    expect(result.error).toBeUndefined()
    const [turn] = result.turns
    expect(turn?.ended).toBe(true)
    expect(turn?.ms).toBeLessThan(5_000)
    expect(result.launches).toBe(1)
    expect(result.alive).toBe(0)
    expect(result.orphans).toBe(0)
  }, 60_000)

  it('restarts a CLI that hangs in initialize and runs the turn', async () => {
    const result = await probe('reply', 'one', {
      PROBE_INIT: 'hang:1',
      PROBE_SETUP_MS: '1000',
    })
    expect(result.error).toBeUndefined()
    const [turn] = result.turns
    expect(turn?.ended).toBe(true)
    expect(turn?.chunks).toContain('text:turn 1: done')
    expect(result.launches).toBe(2)
    // Only the restarted, working process is left (kept warm for reuse).
    expect(result.alive).toBe(1)
  }, 60_000)

  it('reports a CLI that never starts after the restarts, leaving none behind', async () => {
    const result = await probe('reply', 'one', {
      PROBE_INIT: 'hang',
      PROBE_SETUP_MS: '700',
    })
    expect(result.error).toBeUndefined()
    const [turn] = result.turns
    expect(turn?.ended).toBe(true)
    expect(turn?.chunks).toEqual([
      `setup-error:${ACP_SETUP_UNRESPONSIVE_MESSAGE}`,
    ])
    expect(result.launches).toBe(3)
    expect(result.alive).toBe(0)
  }, 60_000)
})

describe.skipIf(process.platform === 'win32')(
  'AcpAgentRuntime stopping an agent on Windows',
  () => {
    it.each([
      ['ignores the cancel', 'stuck', 'stop', { PROBE_GRACE_MS: '500' }],
      ['hangs while starting', 'reply', 'stop-setup', { PROBE_INIT: 'hang' }],
    ])(
      'ends the whole process tree of one that %s',
      async (_, scenario, plan, env) => {
        const result = await probe(scenario, plan, {
          ...(env as Record<string, string>),
          PROBE_WINDOWS: '1',
        })
        expect(result.taskkills[0]).toBe('/T /F /PID <agent>')
        expect(result.taskkills).not.toContain('/T /F /PID <other>')
        expect(result.turns[0]?.ended).toBe(true)
      },
      60_000,
    )
  },
)

describe('AcpAgentRuntime when the access mode changes mid-conversation', () => {
  it('resumes the agent with the new mode rules, not the ones it started with', async () => {
    const result = await probe('reply', 'switch-mode')
    expect(result.error).toBeUndefined()
    expect(result.requests).toContain('session/load')
    expect(result.systemPrompts).toHaveLength(2)
    expect(result.systemPrompts[0]).toContain('## Full access')
    expect(result.systemPrompts[1]).toContain('## Manual mode')
    expect(result.systemPrompts[1]).not.toContain('## Full access')
  }, 60_000)

  it('tells a custom agent the mode rules in the message, once per mode', async () => {
    // OpenCode and other custom CLIs ignore `_meta.systemPrompt`.
    const { promptTexts } = await probe('reply', 'switch-mode')
    expect(promptTexts).toHaveLength(3)
    expect(promptTexts[0]).toContain('## Full access')
    expect(promptTexts[0]).toContain('one')
    expect(promptTexts[1]).not.toContain('## Full access')
    expect(promptTexts[2]).toContain('## Manual mode')
    expect(promptTexts[2]).toContain('three')
  }, 60_000)
})

describe('AcpAgentRuntime with a chat that must not be saved', () => {
  it('writes no session file, and still resumes the agent', async () => {
    const result = await probe('reply', 'incognito')
    expect(result.error).toBeUndefined()
    expect(result.turns.map((turn) => turn.ended)).toEqual([true, true])
    expect(result.savedFiles).toBe(0)
    // The process was closed in between; the record in memory brought it back.
    expect(result.requests).toContain('session/load')
    expect(result.promptTexts[1]).toContain('two')
    expect(result.promptTexts[1]).not.toContain('one')
  }, 60_000)

  it('starts a new session after the agent refused the first message', async () => {
    const result = await probe('limit:0,reply', 'incognito')
    expect(
      result.requests.filter((method) => method === 'session/new'),
    ).toEqual(['session/new', 'session/new'])
    expect(result.savedFiles).toBe(0)
  }, 60_000)

  // Named so that Roo does not start the user's own to read its version.
  const claude = { PROBE_AGENT: 'claude', CLAUDE_CODE_EXECUTABLE: '/none' }

  it.each([
    ['was closed to make room', 'incognito'],
    ['ended by itself', 'incognito-killed'],
  ])(
    'has Claude Code keep no transcript, and gives it the chat again after its process %s',
    async (_name, plan) => {
      const result = await probe('reply', plan, claude)
      expect(result.error).toBeUndefined()
      expect(result.turns.map((turn) => turn.chunks.at(-1))).toEqual([
        'finish',
        'finish',
      ])
      expect(result.transcripts.length).toBeGreaterThan(1)
      expect(result.transcripts).not.toContain(true)
      expect(result.promptTexts).toHaveLength(2)
      expect(result.promptTexts[1]).toContain('one')
      expect(result.promptTexts[1]).toContain('two')
      expect(result.savedFiles).toBe(0)
    },
    60_000,
  )

  it.each([
    ['an ordinary chat', 'one'],
    ['a scheduled run', 'discard'],
  ])(
    'lets Claude Code keep the transcript of %s',
    async (_name, plan) => {
      const result = await probe('reply', plan, claude)
      expect(result.error).toBeUndefined()
      expect(result.transcripts).toEqual([true])
    },
    60_000,
  )

  it('keeps the session file of an ordinary chat', async () => {
    expect((await probe('reply', 'one')).savedFiles).toBe(1)
  }, 60_000)
})

describe('AcpAgentRuntime discarding a scheduled run', () => {
  const plans: Array<[string, string, string, Record<string, string>]> = [
    ['finished', 'reply', 'discard', {}],
    ['stopped', 'silent', 'discard-stop', {}],
    ['stopped, ignoring the cancel', 'stuck', 'discard-stop', {}],
    ['stopped as its prompt is sent', 'stuck', 'discard-start', {}],
    ['still starting', 'reply', 'discard-setup', { PROBE_INIT: 'hang' }],
  ]
  it.each(plans)(
    'leaves no process or saved session of an agent that is %s',
    async (_state, scenario, plan, env) => {
      const result = await probe(scenario, plan, {
        PROBE_GRACE_MS: '500',
        ...env,
      })
      expect(result.error).toBeUndefined()
      expect(result.launches).toBe(1)
      expect(result.alive).toBe(0)
      expect(result.savedFiles).toBe(0)
    },
    60_000,
  )

  it('still resumes the agent when it stalls during the run', async () => {
    const result = await probe('stuck,reply', 'discard', {
      PROBE_STALL_MS: '1500',
      PROBE_GRACE_MS: '500',
    })
    expect(result.error).toBeUndefined()
    expect(result.launches).toBe(2)
    expect(result.requests).toContain('session/load')
    expect(result.turns[0]?.chunks).toContain('text:turn 2: done')
    expect(result.alive).toBe(0)
    expect(result.savedFiles).toBe(0)
  }, 60_000)
})

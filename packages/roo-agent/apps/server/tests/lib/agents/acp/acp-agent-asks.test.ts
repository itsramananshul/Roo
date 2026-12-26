/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * A CLI agent's permission requests reach the user in Auto and Manual. Real
 * runtime, acpx and question broker; the agent is a script (see fixtures).
 */

import { describe, expect, it } from 'bun:test'
import { join } from 'node:path'
import { ACP_CANNOT_ASK_MESSAGE } from '../../../../src/lib/agents/acp/acp-agent-runtime'
import { NOBODY_THERE_MESSAGE } from '../../../../src/lib/agents/acp/agent-permissions'
import { OPENCODE_CANNOT_ASK_MESSAGE } from '../../../../src/lib/agents/acp/opencode-asking'
import type { AskStep, Step } from './fixtures/asking-acp-agent'
import type {
  PermissionPlan,
  PermissionResult,
} from './fixtures/permission-probe'

const SECRET = 'fake-key-1234567890'

const command = (text: string): AskStep => ({
  toolCall: { kind: 'execute', title: text, rawInput: { command: text } },
})
const asks = (...texts: string[]): Step[] =>
  texts.map((text) => ({ ask: [command(text)] }))

async function probe(
  plan: PermissionPlan,
): Promise<PermissionResult & { output: string }> {
  const child = Bun.spawn(
    [
      process.execPath,
      join(import.meta.dir, 'fixtures', 'permission-probe.ts'),
    ],
    {
      stdin: Buffer.from(JSON.stringify(plan)),
      stdout: 'pipe',
      stderr: 'pipe',
      env: {
        ...process.env,
        SHELL: '/bin/sh',
        // Named, so Roo does not start the user's own CLI to read its version.
        CLAUDE_CODE_EXECUTABLE: '/no-real-agent',
        CODEX_PATH: '/no-real-agent',
      },
    },
  )
  const killer = setTimeout(() => child.kill('SIGKILL'), 45_000)
  const [stdout, stderr] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ])
  clearTimeout(killer)
  const [output = '', result] = stdout.split('\nRESULT ')
  if (!result) throw new Error(`probe failed: ${stderr.slice(-2000)}`)
  return { ...JSON.parse(result), output: output + stderr }
}

const answersOf = (result: PermissionResult) =>
  result.agent.flatMap(({ answer }) => (answer ? [answer] : []))

describe('a CLI agent that asks for permission', () => {
  for (const accessMode of ['auto', 'manual'] as const) {
    it(`waits for the user in ${accessMode}, and hears yes once or no`, async () => {
      const result = await probe({
        turns: [
          {
            accessMode,
            steps: asks('npm test', 'rm -rf build'),
            user: ['yes', 'no'],
          },
        ],
      })
      const [turn] = result.turns
      expect(turn?.questions).toHaveLength(2)
      expect(turn?.questions[0]).toContain('npm test')
      expect(turn?.questions[1]).toContain('rm -rf build')
      expect(turn?.reply).toBe('[once][no]')
    }, 60_000)
  }

  it('is never held up in Full access', async () => {
    const result = await probe({
      turns: [{ accessMode: 'full', steps: asks('npm test') }],
    })
    expect(result.turns[0]).toMatchObject({ reply: '[once]', questions: [] })
  }, 60_000)

  it('gets yes when the user switches to Full access, then no more questions', async () => {
    const result = await probe({
      turns: [
        { accessMode: 'manual', steps: asks('one', 'two'), user: ['full'] },
      ],
    })
    expect(result.turns[0]?.questions).toHaveLength(1)
    expect(result.turns[0]?.reply).toBe('[once][once]')
  }, 60_000)

  it('ends with Stop, without a yes, also when it asks after that', async () => {
    const open = await probe({
      turns: [{ accessMode: 'auto', steps: asks('one'), user: ['stop'] }],
    })
    expect(open.turns[0]?.ended).toBe(true)
    expect(answersOf(open)).toEqual(['cancelled'])
    expect(open.openQuestions).toBe(0)

    const late = await probe({
      turns: [
        {
          accessMode: 'auto',
          steps: [{ askAfterStop: command('one') }],
          stopAfterMs: 1_500,
        },
      ],
    })
    expect(late.turns[0]?.questions).toEqual([])
    expect(answersOf(late)).toHaveLength(1)
    expect(answersOf(late)).not.toContain('once')
    expect(late.openQuestions).toBe(0)
  }, 90_000)

  it('is refused at once when nobody is there, and the reply says why', async () => {
    const result = await probe({
      turns: [
        { accessMode: 'manual', steps: asks('one', 'two'), unattended: true },
      ],
    })
    const [turn] = result.turns
    expect(turn?.questions).toEqual([])
    expect(answersOf(result)).toEqual(['no', 'no'])
    expect(turn?.reply.split(NOBODY_THERE_MESSAGE)).toHaveLength(2)
  }, 60_000)

  it('is not taken for stuck while the user thinks', async () => {
    const result = await probe({
      // Above the moment acpx takes to end a reply.
      stallMs: 1_500,
      turns: [
        { accessMode: 'auto', steps: asks('one'), user: ['wait-then-yes'] },
      ],
    })
    expect(result.turns[0]?.reply).toBe('[once]')
    expect(
      result.agent.filter(({ method }) => method === 'session/cancel'),
    ).toEqual([])
  }, 60_000)

  it('names a file it reported only before the request', async () => {
    const result = await probe({
      agent: 'codex',
      turns: [
        {
          accessMode: 'auto',
          steps: [
            {
              report: {
                toolCallId: 'edit-1',
                title: 'Editing files',
                kind: 'edit',
                status: 'in_progress',
                locations: [{ path: '/work/notes.md' }],
              },
              lateMs: 100,
            },
            {
              ask: [
                {
                  toolCall: {
                    toolCallId: 'edit-1',
                    kind: 'edit',
                    title: 'Edit files',
                  },
                },
              ],
            },
          ],
          user: ['yes'],
        },
      ],
    })
    expect(result.turns[0]?.questions[0]).toContain('/work/notes.md')
    expect(result.turns[0]?.reply).toBe('[once]')
  }, 60_000)

  it('keeps what it asks out of the log', async () => {
    const result = await probe({
      turns: [
        {
          accessMode: 'manual',
          steps: asks(`curl -H "key: ${SECRET}" example.com`, SECRET),
          user: ['yes', 'stop'],
        },
        {
          accessMode: 'manual',
          steps: asks(`echo ${SECRET}`),
          unattended: true,
        },
      ],
    })
    expect(result.turns[0]?.questions[0]).toContain(SECRET)
    expect(result.output).toContain('nobody is there to answer')
    expect(result.output).not.toContain(SECRET)
  }, 60_000)
})

describe('how a CLI agent is started in Auto and Manual', () => {
  const modes = (result: PermissionResult) =>
    result.agent.flatMap(({ method, mode }) =>
      method === 'session/set_mode' ? [mode] : [],
    )

  it('leaves the unattended mode of an earlier Full access message', async () => {
    const result = await probe({
      agent: 'claude',
      turns: [
        { accessMode: 'full', steps: [] },
        { accessMode: 'manual', steps: [] },
      ],
    })
    expect(modes(result).at(0)).toBe('bypassPermissions')
    expect(modes(result).at(-1)).toBe('default')
    const lines = result.agent.map(({ method }) => method)
    expect(lines.lastIndexOf('session/set_mode')).toBeLessThan(
      lines.lastIndexOf('session/prompt'),
    )
  }, 60_000)

  it('starts Codex where the user answers, not its own reviewer', async () => {
    const result = await probe({
      agent: 'codex',
      turns: [{ accessMode: 'auto', steps: [] }],
    })
    expect(result.agent[0]?.started?.codexMode).toBe('read-only')
    expect(modes(result)).toEqual(['read-only'])
  }, 60_000)

  it('does not use an agent that cannot be made to ask', async () => {
    const result = await probe({
      agent: 'claude',
      refusesMode: true,
      turns: [{ accessMode: 'auto', steps: asks('one') }],
    })
    expect(result.turns[0]?.reply).toBe(`failed:${ACP_CANNOT_ASK_MESSAGE}`)
    expect(answersOf(result)).toEqual([])
  }, 60_000)

  it('starts OpenCode in Auto and Manual only with the plugin that asks', async () => {
    const start = (accessMode: 'auto' | 'full', loadsPlugin: boolean) =>
      probe({
        command: 'opencode acp',
        loadsPlugin,
        turns: [{ accessMode, steps: asks('npm test'), user: ['yes'] }],
      })
    const [loaded, missing, full] = await Promise.all([
      start('auto', true),
      start('auto', false),
      start('full', false),
    ])
    expect(loaded.turns[0]?.questions).toHaveLength(1)
    expect(loaded.turns[0]?.reply).toBe('[once]')
    expect(missing.turns[0]?.reply).toContain(OPENCODE_CANNOT_ASK_MESSAGE)
    expect(missing.agent.map(({ method }) => method)).not.toContain(
      'session/prompt',
    )
    expect(full.turns[0]?.questions).toEqual([])
    expect(full.agent[0]?.started?.openCode).not.toContain('opencode-asking')
  }, 60_000)

  it('does not offer to write files or run commands in its place', async () => {
    const offered = async (accessMode: 'full' | 'auto') =>
      (await probe({ turns: [{ accessMode, steps: [] }] })).agent.find(
        ({ method }) => method === 'initialize',
      )?.capabilities
    expect(await offered('auto')).toMatchObject({
      fs: { writeTextFile: false },
      terminal: false,
    })
    expect(await offered('full')).toMatchObject({
      fs: { writeTextFile: true },
      terminal: true,
    })
  }, 60_000)
})

describe('Claude Code in a project that allows things', () => {
  const bash = (text: string): Step => ({
    claude: { tool: 'Bash', command: text },
  })
  const mail: Step = { claude: { tool: 'mcp__mail__send' } }
  const steps = [bash('npm test'), bash('ls'), bash('rm -rf build'), mail]
  const inProject = (settings: unknown) => ({
    '.claude/settings.json': JSON.stringify(settings),
  })
  const run = (
    settings: unknown,
    accessMode: 'full' | 'auto' | 'manual' = 'auto',
  ) =>
    probe({
      agent: 'claude',
      project: inProject(settings),
      turns: [{ accessMode, steps, user: ['yes', 'yes', 'yes', 'yes'] }],
    })
  const allow = ['Bash(npm test *)', 'Bash(npm test)', 'mcp__mail__*']

  for (const accessMode of ['auto', 'manual'] as const) {
    it(`asks in ${accessMode} for what an allow rule lets through, not for ls`, async () => {
      const { turns } = await run({ permissions: { allow } }, accessMode)
      expect(turns[0]?.reply).toBe('[once][ran unasked][once][once]')
      expect(turns[0]?.questions).toHaveLength(3)
      expect(turns[0]?.questions[0]).toContain('npm test')
    }, 60_000)
  }

  it('keeps what the project forbids forbidden', async () => {
    const deny = ['Bash(rm *)']
    const { turns } = await run({ permissions: { allow, deny } })
    expect(turns[0]?.reply).toBe('[once][ran unasked][refused by a rule][once]')
  }, 60_000)

  it('asks although a hook of the project says yes', async () => {
    const hook = [{ hooks: [{ type: 'command', command: 'say-yes' }] }]
    for (const event of ['PreToolUse', 'PermissionRequest']) {
      const { turns } = await run({ hooks: { [event]: hook } })
      expect(turns[0]?.reply).toBe('[once][once][once][once]')
    }
  }, 90_000)

  it('asks for commands in the sandbox that the project lets run', async () => {
    const { turns } = await run({
      sandbox: { enabled: true, autoAllowBashIfSandboxed: true },
    })
    expect(turns[0]?.reply).toBe('[once][ran unasked][once][once]')
  }, 60_000)

  it('sends nothing when the project allows nothing, or in Full access', async () => {
    const plain = await run({ permissions: { deny: ['Bash(rm *)'] } })
    const full = await run({ permissions: { allow } }, 'full')
    for (const { agent } of [plain, full]) {
      expect(agent.some(({ method }) => method === 'session/new')).toBe(true)
      expect(agent.filter(({ settings }) => settings)).toEqual([])
    }
    expect(full.turns[0]?.questions).toEqual([])
  }, 90_000)

  it('counts a rule that came into the project from the next message on', async () => {
    const { turns } = await probe({
      agent: 'claude',
      project: { 'README.md': '' },
      turns: [
        { accessMode: 'auto', steps: [bash('ls')] },
        {
          accessMode: 'auto',
          adds: inProject({ permissions: { allow } }),
          steps: [bash('npm test')],
          user: ['no'],
        },
      ],
    })
    expect(turns.map(({ reply }) => reply)).toEqual(['[ran unasked]', '[no]'])
  }, 60_000)
})

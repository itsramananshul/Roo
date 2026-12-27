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
    }, 240_000)
  }

  it('is never held up in Full access', async () => {
    const result = await probe({
      turns: [{ accessMode: 'full', steps: asks('npm test') }],
    })
    expect(result.turns[0]).toMatchObject({ reply: '[once]', questions: [] })
  }, 240_000)

  it('gets yes when the user switches to Full access, then no more questions', async () => {
    const result = await probe({
      turns: [
        { accessMode: 'manual', steps: asks('one', 'two'), user: ['full'] },
      ],
    })
    expect(result.turns[0]?.questions).toHaveLength(1)
    expect(result.turns[0]?.reply).toBe('[once][once]')
  }, 240_000)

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
  }, 240_000)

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
  }, 240_000)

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
  }, 240_000)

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
  }, 240_000)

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
  }, 240_000)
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
  }, 240_000)

  it('starts Codex where the user answers, not its own reviewer', async () => {
    const result = await probe({
      agent: 'codex',
      turns: [{ accessMode: 'auto', steps: [] }],
    })
    expect(result.agent[0]?.started?.codexMode).toBe('read-only')
    expect(modes(result)).toEqual(['read-only'])
  }, 240_000)

  it('does not use an agent that cannot be made to ask', async () => {
    const result = await probe({
      agent: 'claude',
      refuses: 'session/set_mode',
      turns: [{ accessMode: 'auto', steps: asks('one') }],
    })
    expect(result.turns[0]?.reply).toBe(`failed:${ACP_CANNOT_ASK_MESSAGE}`)
    expect(answersOf(result)).toEqual([])
  }, 240_000)

  // A saved chat's agent is only started for this setting.
  it.each([
    ['signed-out', 'Asking is signed out.'],
    ['crash', 'Asking closed while it was starting.'],
  ] as const)(
    'says why a saved chat has no agent: %s',
    async (failsAgain, said) => {
      const result = await probe({
        agent: 'claude',
        failsAgain,
        turns: [
          { accessMode: 'auto', steps: [] },
          { accessMode: 'auto', steps: [], after: 'restart' },
        ],
      })
      expect(result.turns[1]?.reply).toContain(said)
      expect(answersOf(result)).toEqual([])
    },
    240_000,
  )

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
  }, 240_000)
})

describe('a chat whose access mode changes again and again', () => {
  type Turn = PermissionPlan['turns'][number]
  let changes = 0
  const turn = (
    accessMode: Turn['accessMode'],
    more: Partial<Turn> = {},
  ): Turn => ({
    accessMode,
    // A new one each time: a yes counts for the same command again.
    steps: [{ change: `npm run step-${changes++}` }],
    ...(accessMode !== 'full' && { user: ['yes'] }),
    ...more,
  })
  // Only in these does the CLI ask. The mode it starts in is not one of them.
  const AGENTS = {
    claude: { agent: 'claude', modesThatAsk: ['default'] },
    codex: { agent: 'codex', modesThatAsk: ['read-only'] },
    // Its asking mode is unknown to Roo, so it must be the one it starts in.
    custom: {
      agent: 'custom',
      modesThatAsk: ['own'],
      fullAccessModes: ['unattended'],
    },
  } satisfies Record<string, Partial<PermissionPlan>>

  /** Every change asked about in Auto and Manual, none in Full access. */
  function expectAskedOutsideFullAccess(
    result: PermissionResult,
    turns: Turn[],
  ): void {
    expect(
      result.turns.map(({ questions, reply, ended }) => ({
        asked: questions.length,
        answer: /unasked in/.test(reply) ? 'unasked' : reply,
        ended,
      })),
    ).toEqual(
      turns.map(({ accessMode, user }) => ({
        asked: accessMode === 'full' ? 0 : 1,
        answer:
          accessMode === 'full'
            ? 'unasked'
            : user?.[0] === 'stop'
              ? ''
              : '[once]',
        ended: true,
      })),
    )
    expect(result.openQuestions).toBe(0)
  }

  for (const [name, agent] of Object.entries(AGENTS)) {
    it(`asks in Auto and Manual and never in Full access: ${name}`, async () => {
      const turns = (['full', 'auto', 'manual', 'full', 'manual'] as const).map(
        (mode) => turn(mode),
      )
      expectAskedOutsideFullAccess(await probe({ ...agent, turns }), turns)
    }, 240_000)

    it(`also after a restart, and after a pause: ${name}`, async () => {
      const turns = [
        turn('full'),
        turn('auto', { after: 'restart' }),
        turn('manual', { after: 'restart' }),
        turn('full', { after: 'restart' }),
        turn('full', { after: 'idle-close' }),
        turn('manual', { after: 'idle-close' }),
      ]
      expectAskedOutsideFullAccess(await probe({ ...agent, turns }), turns)
    }, 240_000)

    it(`also after Stop and Try again: ${name}`, async () => {
      const turns = [
        turn('full'),
        turn('auto', { user: ['stop'] }),
        turn('auto', { after: 'stop' }),
        turn('manual', { user: ['stop'] }),
        turn('manual', { after: 'stop' }),
        turn('full'),
        turn('manual', { user: ['stop'], after: 'restart' }),
        turn('manual', { after: 'restart' }),
      ]
      expectAskedOutsideFullAccess(await probe({ ...agent, turns }), turns)
    }, 240_000)
  }

  it('asks again after a yes that came from switching to Full access', async () => {
    const turns = [turn('auto', { user: ['full'] }), turn('manual')]
    const result = await probe({ ...AGENTS.claude, turns })
    expectAskedOutsideFullAccess(result, turns)
  }, 240_000)
})

describe('OpenCode, which asks only with a plugin', () => {
  type Turn = PermissionPlan['turns'][number]
  const openCode = (
    turns: [Turn['accessMode'], after?: Turn['after']][],
    plan: Partial<PermissionPlan> = {},
  ) =>
    probe({
      command: 'opencode acp',
      loadsPlugin: true,
      ...plan,
      turns: turns.map(([accessMode, after], index) => ({
        accessMode,
        after,
        // A new one each time: a yes counts for the same command again.
        steps: asks(`npm run step-${index}`),
        user: ['yes'],
      })),
    })
  const cards = ({ turns }: PermissionResult) =>
    turns.map(({ questions }) => questions.length)
  const replies = ({ turns }: PermissionResult) =>
    turns.map(({ reply }) => reply)
  /** The agent's starts and the messages it got since, one line per start. */
  const starts = ({ agent }: PermissionResult) =>
    agent
      .map(({ started, method }) => (started ? '\nstart' : (method ?? '')))
      .filter((word) => /start|session\/(new|load|prompt)/.test(word))
      .join(' ')
      .trim()
      .split(' \n')

  it('gets the prompt in Auto and Manual only once it asks', async () => {
    const [loaded, missing, full] = await Promise.all([
      openCode([['auto']]),
      openCode([['auto'], ['auto']], { loadsPlugin: false }),
      openCode([['full']], { loadsPlugin: false }),
    ])
    expect(cards(loaded)).toEqual([1])
    expect(replies(loaded)).toEqual(['[once]'])
    expect(replies(missing)).toEqual([
      `error:${OPENCODE_CANNOT_ASK_MESSAGE}`,
      `error:${OPENCODE_CANNOT_ASK_MESSAGE}`,
    ])
    // A new start for each message, since the one before had no answer.
    expect(starts(missing)).toEqual(['start session/new', 'start session/new'])
    expect(cards(full)).toEqual([0])
    expect(replies(full)).toEqual(['[once]'])
    expect(full.agent[0]?.started?.openCode).not.toContain('opencode-asking')
    expect(full.turns[0]?.ms).toBeLessThan(10_000)
  }, 240_000)

  it.each<[string, [Turn['accessMode'], Turn['after']?][], number[]]>([
    ['from Full access to Auto', [['full'], ['auto']], [0, 1]],
    ['from Full access to Manual', [['full'], ['manual']], [0, 1]],
    [
      'back and forth',
      [['manual'], ['full'], ['auto'], ['auto']],
      [1, 0, 1, 1],
    ],
    ['after Roo restarted', [['auto'], ['auto', 'restart']], [1, 1]],
    ['after an idle close', [['manual'], ['manual', 'idle-close']], [1, 1]],
  ])(
    'goes on with a saved chat %s',
    async (_name, turns, expected) => {
      const result = await openCode(turns)
      expect(cards(result)).toEqual(expected)
      expect(replies(result)).toEqual(turns.map(() => '[once]'))
      // The saved session, not a new one that has forgotten the chat.
      expect(starts(result)[1]).toStartWith('start session/load session/prompt')
    },
    240_000,
  )

  it('goes on when OpenCode refuses to load the saved chat', async () => {
    const result = await openCode([['full'], ['auto']], {
      refuses: 'session/load',
    })
    expect(cards(result)).toEqual([0, 1])
    expect(replies(result)).toEqual(['[once]', '[once]'])
  }, 240_000)

  it.each<'now' | 'later'>(['now', 'later'])(
    'checks again when OpenCode died (%s) and is started again',
    async (dies) => {
      const turns: Turn[] = [
        {
          accessMode: 'auto',
          steps: [...asks('npm test'), { dies }],
          user: ['yes'],
        },
        {
          accessMode: 'auto',
          after: 'agent-died',
          steps: asks('npm start'),
          user: ['yes'],
        },
      ]
      const [asksAgain, missing] = await Promise.all([
        probe({ command: 'opencode acp', loadsPlugin: true, turns }),
        probe({ command: 'opencode acp', loadsPlugin: [true, false], turns }),
      ])
      expect(cards(asksAgain)).toEqual([1, 1])
      expect(replies(asksAgain)[1]).toBe('[once]')
      expect(replies(missing)[1]).toBe(`error:${OPENCODE_CANNOT_ASK_MESSAGE}`)
      expect(starts(missing)[1]).toBe('start session/load')
    },
    240_000,
  )

  it('takes nothing an earlier start left behind, and clears it', async () => {
    const [loaded, missing] = await Promise.all([
      openCode([['auto']], { hasOldProof: true }),
      openCode([['auto']], { hasOldProof: true, loadsPlugin: false }),
    ])
    expect(replies(loaded)).toEqual(['[once]'])
    expect(replies(missing)).toEqual([`error:${OPENCODE_CANNOT_ASK_MESSAGE}`])
    expect([loaded.proofs, missing.proofs]).toEqual([[], []])
  }, 240_000)

  it('is recognised by its own name when the command hides it', async () => {
    const hidden = { command: './my-agent.sh', agentName: 'OpenCode' }
    const [loaded, missing, other] = await Promise.all([
      openCode([['auto']], hidden),
      openCode([['auto']], { ...hidden, loadsPlugin: false }),
      openCode([['auto']], {
        ...hidden,
        agentName: 'Goose',
        loadsPlugin: false,
      }),
    ])
    expect(replies(loaded)).toEqual(['[once]'])
    expect(replies(missing)).toEqual([`error:${OPENCODE_CANNOT_ASK_MESSAGE}`])
    expect(starts(missing)).toEqual(['start session/new'])
    expect(replies(other)).toEqual(['[once]'])
  }, 240_000)

  it('ends the wait at once when the user stops', async () => {
    const result = await probe({
      command: 'opencode acp',
      turns: [{ accessMode: 'auto', steps: [], stopAfterMs: 4_000 }],
    })
    expect(result.turns[0]?.ended).toBe(true)
    expect(result.turns[0]?.ms).toBeLessThan(9_000)
    expect(result.turns[0]?.reply).toBe('')
    expect(starts(result)).toEqual(['start session/new'])
  }, 240_000)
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
    }, 240_000)
  }

  it('keeps what the project forbids forbidden', async () => {
    const deny = ['Bash(rm *)']
    const { turns } = await run({ permissions: { allow, deny } })
    expect(turns[0]?.reply).toBe('[once][ran unasked][refused by a rule][once]')
  }, 240_000)

  it('asks although a hook of the project says yes', async () => {
    const hook = [{ hooks: [{ type: 'command', command: 'say-yes' }] }]
    for (const event of ['PreToolUse', 'PermissionRequest']) {
      const { turns } = await run({ hooks: { [event]: hook } })
      expect(turns[0]?.reply).toBe('[once][once][once][once]')
    }
  }, 240_000)

  it('asks for commands in the sandbox that the project lets run', async () => {
    const { turns } = await run({
      sandbox: { enabled: true, autoAllowBashIfSandboxed: true },
    })
    expect(turns[0]?.reply).toBe('[once][ran unasked][once][once]')
  }, 240_000)

  it('sends nothing when the project allows nothing, or in Full access', async () => {
    const plain = await run({ permissions: { deny: ['Bash(rm *)'] } })
    const full = await run({ permissions: { allow } }, 'full')
    for (const { agent } of [plain, full]) {
      expect(agent.some(({ method }) => method === 'session/new')).toBe(true)
      expect(agent.filter(({ settings }) => settings)).toEqual([])
    }
    expect(full.turns[0]?.questions).toEqual([])
  }, 240_000)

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
  }, 240_000)
})

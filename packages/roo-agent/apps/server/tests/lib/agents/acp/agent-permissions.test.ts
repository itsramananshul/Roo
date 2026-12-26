/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { describe, expect, it } from 'bun:test'
import type { AcpPermissionRequest, AcpxToolCall } from '@roo/acpx-ai-provider'
import type { ChatAccessMode } from '@roo/shared/schemas/agent'
import { answerForFullAccess } from '../../../../src/api/services/access-mode-change'
import {
  type AgentPermissionScope,
  AgentPermissions,
} from '../../../../src/lib/agents/acp/agent-permissions'
import { permissionQuestion } from '../../../../src/lib/agents/acp/permission-question'
import {
  AskUserBroker,
  MAX_ASK_QUESTION_CHARS,
} from '../../../../src/lib/ask-user/ask-user-broker'

type Raw = AcpPermissionRequest['raw']

const ONCE = { optionId: 'once', name: 'Yes', kind: 'allow_once' } as const
const ALWAYS = { optionId: 'ever', name: 'Ever', kind: 'allow_always' } as const
const REJECT = { optionId: 'no', name: 'No', kind: 'reject_once' } as const

function request(
  toolCall: Partial<Raw['toolCall']>,
  extra: Partial<Raw> = {},
): Raw {
  return {
    sessionId: 's',
    toolCall: { toolCallId: 'call', ...toolCall },
    options: [ALWAYS, ONCE, REJECT],
    ...extra,
  }
}

const run = (command: string, extra = {}) =>
  request({
    kind: 'execute',
    title: command,
    rawInput: { command, ...extra },
  })

const textOf = (raw: Raw, reported?: AcpxToolCall) =>
  permissionQuestion(raw, reported)?.text

describe('the words of a permission question', () => {
  it('shows a command as it is, and the folder', () => {
    expect(textOf(run('npm test\n  --watch', { cwd: '/work' }))).toBe(
      'May the agent run this command on your computer? It can then run the same command again until this reply is finished.\nIn the folder /work\nnpm test\n  --watch',
    )
  })

  it('names the files', () => {
    expect(
      textOf(request({ kind: 'edit', rawInput: { file_path: '/work/a.md' } })),
    ).toBe(
      'May the agent change this file on your computer? It can then change it until this reply is finished.\n/work/a.md',
    )
    expect(
      textOf(
        request({
          kind: 'delete',
          locations: [{ path: '/work/a' }, { path: '/work/b' }],
        }),
      ),
    ).toBe(
      'May the agent delete these 2 files on your computer? It can then delete them until this reply is finished.\n/work/a\n/work/b',
    )
    expect(textOf(request({ kind: 'edit', title: 'Edit files' }))).toBe(
      'May the agent change files on your computer? It does not say which.',
    )
  })

  it('names the address, for Codex and Claude Code', () => {
    const codex = textOf(run('npm install', { url: 'https://npm.example' }))
    expect(codex).toStartWith('May the agent connect to this address?')
    expect(codex).toEndWith(
      'https://npm.example\nFor this command:\nnpm install',
    )
    expect(
      textOf(
        request({
          name: 'SandboxNetworkAccess',
          kind: 'other',
          rawInput: { host: 'npm.example' },
        }),
      ),
    ).toEndWith('\nnpm.example')
  })

  it('names the tool of a tool server and what it gets', () => {
    const wanted =
      'May the agent use the tool "send" from "mail"? It can then make the same call again until this reply is finished.\n{\n  "to": "a@b.example"\n}'
    expect(
      textOf(
        request({
          name: 'mcp__mail__send',
          kind: 'other',
          rawInput: { to: 'a@b.example' },
        }),
      ),
    ).toBe(wanted)
    expect(
      textOf(request({ kind: 'execute' }, CODEX_TOOL), {
        type: 'tool_call',
        text: '',
        title: 'mail: send',
        rawInput: {
          server: 'mail',
          tool: 'send',
          arguments: { to: 'a@b.example' },
        },
      }),
    ).toBe(wanted)
  })

  it('says when a yes cannot be for once', () => {
    expect(textOf(run('ls'))).not.toContain('from now on')
    expect(textOf({ ...run('ls'), options: [ALWAYS, REJECT] })).toContain(
      'a yes counts from now on',
    )
  })

  it('says what it leaves out, and shows signs that hide text', () => {
    const long = textOf(run(`start ${'x'.repeat(5_000)} end`)) ?? ''
    expect(long.length).toBeLessThanOrEqual(MAX_ASK_QUESTION_CHARS)
    expect(long).toContain('start x')
    expect(long).toEndWith('x end')
    expect(long).toMatch(/\d+ characters are not shown here/)
    expect(textOf(run('echo a\u202Eb\rc'))).toEndWith('echo a\uFFFDb\uFFFDc')
  })
})

const CODEX_TOOL = { _meta: { is_mcp_tool_approval: true } }

describe('what needs no question', () => {
  it('reading, searching, thinking, and looking at a website', () => {
    for (const kind of ['read', 'search', 'think', 'fetch'] as const) {
      expect(textOf(request({ kind, title: 'x' }))).toBeUndefined()
    }
  })

  it("Roo's own tools, which follow the access mode themselves", () => {
    expect(
      textOf(request({ name: 'mcp__roo__click', kind: 'other' })),
    ).toBeUndefined()
    expect(
      textOf(
        request(
          { kind: 'execute', rawInput: { server: 'roo', tool: 'click' } },
          CODEX_TOOL,
        ),
      ),
    ).toBeUndefined()
  })

  it('but not what only looks like them', () => {
    // The title of a command is the command.
    expect(textOf(run('mcp__roo__click'))).toBeDefined()
    expect(textOf(run('roo: click'))).toBeDefined()
    // A server the user added as "roo__x".
    expect(
      textOf(request({ name: 'mcp__roo__x__click', kind: 'other' })),
    ).toBeDefined()
    expect(
      textOf(
        request({
          name: 'mcp__roo__click',
          kind: 'other',
          _meta: { claudeCode: { mcpServer: { name: 'r.oo' } } },
        }),
      ),
    ).toBeDefined()
    // Without a kind nobody said that it only reads.
    expect(textOf(request({ title: 'Read a file' }))).toBeDefined()
    // A page a tool server wants the user to open.
    expect(
      textOf(
        request({
          kind: 'fetch',
          rawInput: { serverName: 'mail', url: 'https://mail.example' },
        }),
      ),
    ).toBeDefined()
  })
})

/** One chat of an agent, with the user's side of it. */
function chat(scope: Partial<AgentPermissionScope> = {}) {
  const broker = new AskUserBroker()
  const permissions = new AgentPermissions(broker)
  const state = { mode: 'manual' as ChatAccessMode, notes: [] as string[] }
  const begin = (more: Partial<AgentPermissionScope> = {}) =>
    permissions.begin('session', {
      conversationId: 'c1',
      runId: 'run-1',
      accessMode: () => state.mode,
      onNote: (note) => state.notes.push(note),
      ...scope,
      ...more,
    })
  const ask = async (raw: Raw, signal = new AbortController().signal) => {
    const decision = await permissions.decide(
      'session',
      { sessionId: 's', raw, inferredKind: undefined },
      { signal, reported: () => undefined, startedInFullAccess: false },
    )
    return decision?.outcome
  }
  const answer = (approved: boolean, text?: string) => {
    const [first] = broker.list()
    if (!first) throw new Error('No question is open')
    broker.answer(first.id, { approved, text })
  }
  const shown = async (count = 1) => {
    await Bun.sleep(5)
    expect(broker.list()).toHaveLength(count)
  }
  return { broker, permissions, state, begin, ask, answer, shown }
}

describe('answers to a CLI agent', () => {
  it('hold for the same thing until the run ends', async () => {
    const { begin, ask, answer, shown } = chat()
    begin()
    const first = ask(run('npm test'))
    await shown()
    answer(true)
    expect(await first).toBe('allow_once')
    expect(await ask(run('npm test'))).toBe('allow_once')

    const other = ask(run('npm test', { run_in_background: true }))
    await shown()
    answer(false)
    expect(await other).toBe('reject_once')
    expect(await ask(run('npm test', { run_in_background: true }))).toBe(
      'reject_once',
    )

    // The next turn of the same run, then a new run.
    begin()
    expect(await ask(run('npm test'))).toBe('allow_once')
    begin({ runId: 'run-2' })
    const again = ask(run('npm test'))
    await shown()
    answer(true)
    await again
  })

  it('count for each file of a list', async () => {
    const { begin, ask, answer, shown } = chat()
    const edit = (...paths: string[]) =>
      request({ kind: 'edit', locations: paths.map((path) => ({ path })) })
    begin()
    const both = ask(edit('/a', '/b'))
    await shown()
    answer(true)
    await both
    expect(await ask(edit('/b'))).toBe('allow_once')
    const more = ask(edit('/b', '/c'))
    await shown()
    answer(false)
    expect(await more).toBe('reject_once')
  })

  it('are never kept when the agent did not say what it wants', async () => {
    const { begin, ask, answer, shown } = chat()
    begin()
    for (const _ of [1, 2]) {
      const unknown = ask(request({ kind: 'edit', locations: [{ path: '' }] }))
      await shown()
      answer(true)
      expect(await unknown).toBe('allow_once')
    }
  })

  it('go to every request that waits for the same thing', async () => {
    const { begin, ask, answer, shown } = chat()
    begin()
    const gone = new AbortController()
    const first = ask(run('npm test'), gone.signal)
    const second = ask(run('npm test'))
    await shown()
    // One of the two gives up; the other still wants to know.
    gone.abort()
    await shown()
    answer(true)
    expect(await second).toBe('allow_once')
    await first
  })

  it('are not awaited once nobody wants them', async () => {
    const { broker, begin, ask, shown } = chat()
    begin()
    const gone = new AbortController()
    const only = ask(run('npm test'), gone.signal)
    await shown()
    gone.abort()
    expect(await only).toBe('cancel')
    expect(broker.list()).toEqual([])
  })

  it('pass a typed note on to the agent', async () => {
    const { state, begin, ask, answer, shown } = chat()
    begin()
    const asked = ask(run('npm test'))
    await shown()
    answer(false, 'use bun instead')
    await asked
    expect(state.notes).toEqual(['use bun instead'])
  })
})

describe('the access mode and a CLI agent', () => {
  it('a switch to Full answers yes, but only for as long as it is Full', async () => {
    const { broker, state, begin, ask, answer, shown } = chat()
    begin()
    const open = ask(run('npm test'))
    await shown()
    state.mode = 'full'
    answerForFullAccess(broker, 'c1')
    expect(await open).toBe('allow_once')
    expect(await ask(run('rm -rf build'))).toBe('allow_once')
    expect(state.notes).toEqual([])

    state.mode = 'auto'
    const again = ask(run('npm test'))
    await shown()
    answer(false)
    expect(await again).toBe('reject_once')
  })

  it('a stricter mode counts for an agent started in Full access', async () => {
    const { permissions, state, begin, answer, shown } = chat()
    state.mode = 'full'
    begin()
    const decide = () =>
      permissions.decide(
        'session',
        { sessionId: 's', raw: run('npm test'), inferredKind: undefined },
        {
          signal: new AbortController().signal,
          reported: () => undefined,
          startedInFullAccess: true,
        },
      )
    // Left to acpx, which approves everything in Full access.
    expect(await decide()).toBeUndefined()
    state.mode = 'manual'
    const asked = decide()
    await shown()
    answer(false)
    expect(await asked).toEqual({ outcome: 'reject_once' })
  })
})

describe('when nobody can answer', () => {
  it('refuses at once before, after and without a turn', async () => {
    const { broker, begin, ask } = chat()
    expect(await ask(run('npm test'))).toBe('reject_once')
    const end = begin()
    end()
    expect(await ask(run('npm test'))).toBe('reject_once')
    expect(broker.list()).toEqual([])
  })

  it('closes the question when the turn or the run ends', async () => {
    const { broker, begin, ask, shown } = chat()
    const end = begin()
    const first = ask(run('npm test'))
    await shown()
    end()
    expect(await first).toBe('cancel')

    begin()
    const second = ask(run('npm test'))
    await shown()
    broker.withdrawConversation('c1')
    expect(await second).toBe('cancel')
    expect(broker.list()).toEqual([])
  })

  it('refuses a scheduled task, but lets it read', async () => {
    const told: string[] = []
    const { broker, begin, ask } = chat({ unattended: true })
    begin({ tell: (message) => told.push(message) })
    expect(await ask(run('npm test'))).toBe('reject_once')
    expect(await ask(run('npm run build'))).toBe('reject_once')
    expect(await ask(request({ kind: 'read' }))).toBe('allow_once')
    expect(broker.list()).toEqual([])
    expect(told).toHaveLength(1)
  })

  it('keeps two chats apart', async () => {
    const { broker, permissions, begin, ask, shown } = chat()
    begin()
    permissions.begin('other', {
      conversationId: 'c2',
      runId: 'run-9',
      accessMode: () => 'auto',
    })
    const here = ask(run('npm test'))
    const there = permissions.decide(
      'other',
      { sessionId: 's', raw: run('npm test'), inferredKind: undefined },
      {
        signal: new AbortController().signal,
        reported: () => undefined,
        startedInFullAccess: false,
      },
    )
    await shown(2)
    const [question] = broker.list('c2')
    broker.answer(question?.id ?? '', { approved: true })
    expect(await there).toEqual({ outcome: 'allow_once' })
    await shown(1)
    broker.withdrawConversation('c1')
    expect(await here).toBe('cancel')
  })
})

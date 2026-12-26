/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { describe, expect, it } from 'bun:test'
import type { ChatAccessMode } from '@roo/shared/schemas/agent'
import { answerForFullAccess } from '../../../../src/api/services/access-mode-change'
import {
  type AgentPermissionScope,
  AgentPermissions,
} from '../../../../src/lib/agents/acp/agent-permissions'
import { AskUserBroker } from '../../../../src/lib/ask-user/ask-user-broker'
import {
  type Raw,
  report,
  reportOf,
  request,
  run,
} from './fixtures/permission-requests'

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
  const ask = async (
    raw: Raw,
    signal = new AbortController().signal,
    known = reportOf(raw),
  ) => {
    const decision = await permissions.decide(
      'session',
      { sessionId: 's', raw, inferredKind: undefined },
      { signal, reported: () => known, startedInFullAccess: false },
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

  /** Whether a yes to the first also lets the second pass unasked. */
  async function covers(first: AskedCall, second: AskedCall) {
    const { broker, begin, ask, answer } = chat()
    begin()
    const one = ask(first.raw, undefined, first.known)
    while (broker.list().length === 0) await Bun.sleep(5)
    answer(true)
    expect(await one).toBe('allow_once')
    const two = ask(second.raw, undefined, second.known)
    const asked = await Promise.race([
      two.then(() => false),
      (async () => {
        while (broker.list().length === 0) await Bun.sleep(5)
        return true
      })(),
    ])
    if (asked) answer(false)
    await two
    return !asked
  }

  interface AskedCall {
    raw: Raw
    known?: ReturnType<typeof report>
  }

  it('do not pass from one OpenCode call to another with the same request', async () => {
    const mail = (to: string): AskedCall => ({
      raw: request({ title: 'mail_send', kind: 'other', rawInput: {} }),
      known: report({ title: 'mail_send', kind: 'other', rawInput: { to } }),
    })
    expect(await covers(mail('a@x.example'), mail('b@x.example'))).toBe(false)
    expect(await covers(mail('a@x.example'), mail('a@x.example'))).toBe(true)

    const remove = (workdir: string): AskedCall => ({
      raw: run('rm -rf *'),
      known: report({ rawInput: { command: 'rm -rf *', workdir } }),
    })
    expect(await covers(remove('/work/build'), remove('/work/src'))).toBe(false)
  })

  it('are never kept when only a title is known', async () => {
    const titled = {
      raw: request({ title: 'Run tool', kind: 'other' }),
      known: report({ title: 'Run tool' }),
    }
    expect(await covers(titled, titled)).toBe(false)
  }, 10_000)

  it('to a change do not cover deleting the file', async () => {
    const codex = (kind: string, newText: string): AskedCall => ({
      raw: request({ kind: 'edit', locations: [{ path: '/work/a.md' }] }),
      known: report({
        kind: 'edit',
        locations: [{ path: '/work/a.md' }],
        content: [
          {
            type: 'diff',
            path: '/work/a.md',
            oldText: 'a',
            newText,
            _meta: { kind },
          },
        ],
      }),
    })
    const change = codex('update', 'b')
    expect(await covers(change, change)).toBe(true)
    expect(await covers(change, codex('delete', ''))).toBe(false)
  })

  it('to a file that decides what agents may do count once', async () => {
    const settings = {
      raw: request({
        kind: 'edit',
        rawInput: { file_path: '/work/.claude/settings.json' },
      }),
    }
    expect(await covers(settings, settings)).toBe(false)
    const hook = { raw: run('echo x >> .claude/hooks/check.sh') }
    expect(await covers(hook, hook)).toBe(false)
  })

  it('make one card of the two OpenCode asks for a command outside its folder', async () => {
    const known = report({ rawInput: { command: 'ls /x', cwd: '/work' } })
    const folders = {
      raw: request({
        kind: 'other',
        title: 'ls /x',
        locations: [{ path: '/x' }],
        rawInput: { command: 'ls /x', directories: ['/x'], patterns: ['/x/*'] },
      }),
      known,
    }
    const command = { raw: run('ls /x'), known }
    expect(await covers(folders, command)).toBe(true)
    // The other way round the folders were never on a card.
    expect(await covers(command, folders)).toBe(false)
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
          reported: () => reportOf(run('npm test')),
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
        reported: () => reportOf(run('npm test')),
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

describe('a question that comes before the report of its call', () => {
  const folderOnly = request({
    title: 'rm -rf build',
    kind: 'execute',
    rawInput: { command: 'rm -rf build' },
  })
  it.each([
    [
      'names nothing itself',
      request({ kind: 'edit' }),
      report({ rawInput: { path: '/work/garden.txt' } }),
      '/work/garden.txt',
    ],
    [
      'lacks the folder',
      folderOnly,
      report({ rawInput: { command: 'rm -rf build', workdir: '/other' } }),
      '/other',
    ],
  ])('waits a moment for it when it %s', async (_name, raw, known, word) => {
    const { broker, permissions, begin, answer } = chat()
    begin()
    let arrived: typeof known | undefined
    setTimeout(() => {
      arrived = known
    }, 40)
    const decision = permissions.decide(
      'session',
      { sessionId: 's', raw, inferredKind: undefined },
      {
        signal: new AbortController().signal,
        reported: () => arrived,
        startedInFullAccess: false,
      },
    )
    while (broker.list().length === 0) await Bun.sleep(5)
    expect(broker.list()[0]?.question).toContain(word)
    answer(false)
    await decision
  })

  it('asks without it when none comes', async () => {
    const { broker, begin, ask, answer } = chat()
    begin()
    const decision = ask(folderOnly, undefined, report({}))
    while (broker.list().length === 0) await Bun.sleep(5)
    expect(broker.list()[0]?.question).toContain('rm -rf build')
    answer(false)
    expect(await decision).toBe('reject_once')
  })
})

/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { BrowserSession } from '@roo/browser-core/core/session'
import type { Cause } from '@roo/browser-core/core/tab-journal'
import {
  DownloadTracker,
  downloadTiming,
} from '@roo/browser-mcp/tools/downloads-tracker'
import { AskUserBroker } from '../../../src/lib/ask-user/ask-user-broker'
import { OpenQuestions } from '../../../src/lib/risky-downloads/open-questions'
import {
  type DownloadRun,
  lateDownloads,
  RiskyDownloads,
} from '../../../src/lib/risky-downloads/risky-downloads'

type Handler = (event: Record<string, unknown>) => void

const AGENT = 'conversation:c1'
const OTHER_AGENT = 'conversation:c2'
const OUTSIDE = 'mcp:client'
/** Who the browser side says caused a download (DownloadCauses). */
const BY_AGENT: Cause = { by: 'agent', agentId: AGENT }
const BY_OTHER_AGENT: Cause = { by: 'agent', agentId: OTHER_AGENT }
const BY_OUTSIDE: Cause = { by: 'agent', agentId: OUTSIDE }
const BY_USER: Cause = { by: 'user' }
const UNCLEAR: Cause = { by: 'unclear', agentId: AGENT }
/** The agent followed the link, in a page the user had a part in. */
const DIRECT: Cause = { ...UNCLEAR, agentDid: 'direct' }
const TASK_WARNING =
  '**Be careful:** `setup.exe` may be harmful. Roo is downloading it because this task runs with Full access. Only open it if you trust where it came from.'

let dir: string
const heldAfterMs = downloadTiming.heldAfterMs
const { noticeMs, stopMs } = lateDownloads
beforeEach(() => {
  lateDownloads.noticeMs = 1
  lateDownloads.stopMs = 100
  downloadTiming.heldAfterMs = 20
  dir = mkdtempSync(join(tmpdir(), 'roo-risky-'))
})
afterEach(() => {
  downloadTiming.heldAfterMs = heldAfterMs
  lateDownloads.noticeMs = noticeMs
  lateDownloads.stopMs = stopMs
  rmSync(dir, { recursive: true, force: true })
})

function setup(options: Partial<DownloadRun> = {}) {
  const handlers = new Map<string, Handler>()
  const fire = (event: string, payload: Record<string, unknown>) =>
    handlers.get(event)?.(payload)
  const cancelled: string[] = []
  const kept: string[] = []
  const tracker = new DownloadTracker({
    on: (event: string, handler: Handler) => handlers.set(event, handler),
    setDownloadBehavior: async () => {},
    cancelDownload: async ({ guid }: { guid: string }) => {
      cancelled.push(guid)
      fire('downloadProgress', { guid, state: 'canceled' })
    },
    keepDownload: async ({ guid }: { guid: string }) => {
      kept.push(guid)
      return { kept: true }
    },
  } as never)
  const causes = new Map<string, Cause>()
  /** The agents the browser side was told have ended, or are gone. */
  const ended: [string, boolean][] = []
  const session = {
    downloadCauses: {
      causeOf: async (guid: string) => causes.get(guid),
      agentEnded: async (agentId: string, isGone = false) => {
        ended.push([agentId, isGone])
      },
    },
  } as unknown as BrowserSession

  const broker = new AskUserBroker()
  const asked: string[] = []
  const seen = new Set<string>()
  broker.subscribe((pending) => {
    for (const { id, question } of pending) {
      if (!seen.has(id)) asked.push(question)
      seen.add(id)
    }
  })
  const told: string[] = []
  const toldTask: string[] = []
  const stop = new AbortController()
  const run = (conversationId: string): DownloadRun => ({
    conversationId,
    accessMode: 'auto',
    startedAt: 0,
    isTask: false,
    saved: true,
    signal: stop.signal,
    tell: (markdown) => {
      told.push(markdown)
      return true
    },
    ...options,
  })
  const guard = new RiskyDownloads({
    session,
    tracker,
    broker,
    questions: new OpenQuestions(join(dir, 'questions', 'open.json')),
    runOf: (ownerId) =>
      ownerId === OUTSIDE
        ? 'outside'
        : live.has(ownerId)
          ? run(ownerId.split(':')[1])
          : undefined,
  })
  const live = new Set([AGENT, OTHER_AGENT])
  /** The agent's run ends, as the chat service reports it. */
  const endRun = async (reopens = true) => {
    live.delete(AGENT)
    broker.withdrawConversation('c1')
    guard.runEnded(AGENT, {
      accessMode: () => options.accessMode ?? 'auto',
      ...(options.isTask && {
        tellTask: (markdown: string) => void toldTask.push(markdown),
      }),
      reopen: async (work) => {
        if (!reopens) return false
        live.add(AGENT)
        await work()
        live.delete(AGENT)
        return true
      },
    })
  }

  let next = 0
  /** A download begins; `finish` puts the file on disk. */
  const start = (name: string, cause: Cause, url?: string) => {
    const guid = `g${next++}`
    causes.set(guid, cause)
    const path = join(dir, name)
    fire('downloadWillBegin', {
      guid,
      frameId: 'frame',
      url: url ?? `https://files.example/${name}`,
      suggestedFilename: name,
    })
    const finish = () => {
      writeFileSync(path, 'harmless')
      fire('downloadProgress', {
        guid,
        state: 'completed',
        receivedBytes: 8,
        totalBytes: 8,
        filePath: path,
      })
    }
    /** All bytes are in, but the browser holds it behind its own warning. */
    const hold = () =>
      fire('downloadProgress', {
        guid,
        state: 'inProgress',
        receivedBytes: 8,
        totalBytes: 8,
      })
    return { guid, path, finish, hold }
  }
  const answer = async (approved: boolean, text?: string) => {
    while (broker.list().length === 0) await Bun.sleep(5)
    broker.answer(broker.list()[0].id, { approved, text })
  }
  /** The questions open now, once there are `count`. */
  const pending = async (count: number) => {
    while (broker.list().length < count) await Bun.sleep(5)
    return broker.list()
  }
  return {
    answer,
    asked,
    broker,
    cancelled,
    ended,
    endRun,
    guard,
    kept,
    live,
    pending,
    start,
    stop,
    told,
    toldTask,
    tracker,
  }
}

describe('Auto and Manual', () => {
  for (const accessMode of ['auto', 'manual'] as const) {
    it(`${accessMode}: a yes keeps the file`, async () => {
      const t = setup({ accessMode })
      const file = t.start('setup.exe', BY_AGENT)
      file.finish()
      const report = t.guard.report(AGENT, {})
      await t.answer(true)
      expect(await report).toEqual([
        'The user was told that "setup.exe" may be harmful and still wants it.',
      ])
      expect(existsSync(file.path)).toBe(true)
      expect(t.told).toEqual([])
      expect(t.asked).toEqual([
        'I think this file may be harmful: setup.exe\nIt comes from files.example. Do you still want to download it?',
      ])
    })

    it(`${accessMode}: a no deletes a file that already arrived`, async () => {
      const t = setup({ accessMode })
      const file = t.start('setup.exe', BY_AGENT)
      file.finish()
      expect(existsSync(file.path)).toBe(true)
      const report = t.guard.report(AGENT, {})
      await t.answer(false, 'wrong one')
      expect((await report)[0]).toContain('was not downloaded')
      expect((await report)[0]).toContain('the user said no')
      expect((await report)[0]).toContain('Their note: wrong one')
      expect(existsSync(file.path)).toBe(false)
    })
  }

  it('a no cancels a file that is still arriving', async () => {
    const t = setup()
    const file = t.start('setup.exe', BY_AGENT)
    const report = t.guard.report(AGENT, {})
    await t.answer(false)
    expect((await report)[0]).toContain('was not downloaded')
    expect(t.cancelled).toEqual([file.guid])
  })

  it('shows the whole double ending', async () => {
    const t = setup()
    t.start('invoice.pdf.exe', BY_AGENT)
    const report = t.guard.report(AGENT, {})
    await t.answer(false)
    await report
    expect(t.asked[0]).toContain('invoice.pdf.exe')
  })

  it('names the site for a file the page made itself', async () => {
    const t = setup()
    t.start('made.command', BY_AGENT, 'blob:https://app.example/1-2-3')
    const report = t.guard.report(AGENT, {})
    await t.answer(false)
    await report
    expect(t.asked[0]).toContain('It comes from app.example.')
  })

  it('asks once when the same risky file is downloaded twice at once', async () => {
    const t = setup()
    t.start('setup.exe', BY_AGENT, 'blob:https://files.example/one')
    t.start('setup.exe', BY_AGENT, 'blob:https://files.example/two')
    await Bun.sleep(40)
    expect(t.broker.list()).toHaveLength(1)
    expect(t.asked).toHaveLength(1)

    const report = t.guard.report(AGENT, {})
    const [question] = t.broker.list()
    if (!question) throw new Error('no question was asked')
    expect(t.broker.answer(question.id, { approved: false })).toEqual({
      ok: true,
    })
    const messages = await report
    expect(messages).toHaveLength(2)
    for (const message of messages)
      expect(message).toContain('the user said no')
  })

  it('holds an answer until the reply is over, for that file only', async () => {
    const good = 'https://git.example/good/setup.exe'
    for (const approved of [true, false]) {
      const options = { startedAt: 1 }
      const t = setup(options)
      const get = (url: string) => {
        const file = t.start('setup.exe', BY_AGENT, url)
        file.finish()
        return { file, report: t.guard.report(AGENT, {}) }
      }
      const first = get(good)
      await t.answer(approved)
      await first.report
      const same = get(good)
      expect((await same.report)[0]).toContain(
        approved ? 'still wants it' : 'the user said no',
      )
      expect(existsSync(same.file.path)).toBe(approved)
      expect(t.asked).toHaveLength(1)

      const other = get('https://git.example/evil/setup.exe')
      await t.answer(false)
      await other.report
      expect(t.asked).toHaveLength(2)

      options.startedAt = 2
      const nextReply = get(good)
      await t.answer(false)
      await nextReply.report
      expect(t.asked).toHaveLength(3)
    }
  })

  it('says so when he has moved the file before he says no', async () => {
    const t = setup()
    const file = t.start('setup.exe', BY_AGENT)
    file.finish()
    await t.pending(1)
    rmSync(`${file.path}.unconfirmed`)
    const report = t.guard.report(AGENT, {})
    await t.answer(false)
    expect((await report)[0]).toContain('the user may have moved it')
    expect((await report)[0]).not.toContain('was not downloaded')
    expect(t.told[0]).toContain('no longer where it was downloaded to')
  })

  it('keeps a file of the user that has taken the name meanwhile', async () => {
    for (const approved of [false, true]) {
      const t = setup()
      const file = t.start('setup.exe', BY_AGENT)
      file.finish()
      await t.pending(1)
      expect(readdirSync(dir)).toContain('setup.exe.unconfirmed')
      expect(existsSync(file.path)).toBe(false)
      writeFileSync(file.path, "the user's")
      const report = t.guard.report(AGENT, {})
      await t.answer(approved)
      await report
      expect(readFileSync(file.path, 'utf8')).toBe("the user's")
      expect(existsSync(join(dir, 'setup (1).exe'))).toBe(approved)
      expect(existsSync(`${file.path}.unconfirmed`)).toBe(false)
    }
  })

  it('leaves a file alone and says so when it may be another one', async () => {
    const t = setup()
    const file = t.start('setup.exe', BY_AGENT)
    file.finish()
    await t.pending(1)
    const waiting = `${file.path}.unconfirmed`
    rmSync(waiting)
    writeFileSync(waiting, 'something else')
    const report = t.guard.report(AGENT, {})
    await t.answer(false)
    expect((await report)[0]).toContain('could not remove "setup.exe"')
    expect(t.told[0]).toContain('could not remove `setup.exe`')
    expect(existsSync(waiting)).toBe(true)
  })

  it('removes the file and frees the call when the run is stopped', async () => {
    const t = setup()
    const file = t.start('setup.exe', BY_AGENT)
    file.finish()
    const report = t.guard.report(AGENT, { signal: t.stop.signal })
    while (t.broker.list().length === 0) await Bun.sleep(5)
    t.stop.abort(new Error('stopped'))
    await expect(report).rejects.toThrow('stopped')
    await Bun.sleep(20)
    expect(t.broker.list()).toEqual([])
    expect(existsSync(file.path)).toBe(false)
  })

  it('removes the file when the run ends with the question open', async () => {
    const t = setup()
    const file = t.start('setup.exe', BY_AGENT)
    file.finish()
    while (t.broker.list().length === 0) await Bun.sleep(5)
    t.broker.withdrawConversation('c1')
    await Bun.sleep(20)
    expect(existsSync(file.path)).toBe(false)
  })

  it('hands back before a client gives up, then gives the answer', async () => {
    const t = setup()
    const file = t.start('setup.exe', BY_AGENT)
    file.finish()
    const [waiting] = await t.guard.report(AGENT, { budgetMs: 30 })
    expect(waiting).toContain('have not answered yet')
    expect(waiting).toContain(file.guid)
    expect(await t.guard.refusal(file.guid, { budgetMs: 10 })).toContain(
      'have not answered yet',
    )
    await t.answer(false)
    expect(await t.guard.refusal(file.guid, {})).toContain('the user said no')
    expect(await t.guard.report(AGENT, {})).toEqual([])
  })
})

describe('Full access', () => {
  it('keeps the file, asks nothing and says so in the chat', async () => {
    const t = setup({ accessMode: 'full' })
    const file = t.start('setup.exe', BY_AGENT)
    file.finish()
    expect(await t.guard.report(AGENT, {})).toEqual([
      '"setup.exe" may be harmful. Roo has told the user so in the chat.',
    ])
    expect(existsSync(file.path)).toBe(true)
    expect(t.asked).toEqual([])
    expect(t.told).toHaveLength(1)
    expect(t.told[0]).toContain('`setup.exe` may be harmful')
  })

  it("says in a scheduled task's result that the task has Full access", async () => {
    const t = setup({ accessMode: 'full', isTask: true })
    t.start('setup.exe', BY_AGENT).finish()
    expect(await t.guard.report(AGENT, {})).toEqual([
      '"setup.exe" may be harmful. Roo has told the user so in the task\'s result.',
    ])
    expect(t.told).toEqual([TASK_WARNING])
  })

  it('does not let a file name format the message', async () => {
    const t = setup({ accessMode: 'full' })
    t.start('a`**b**[x](y).exe', BY_AGENT)
    await t.guard.report(AGENT, {})
    expect(t.told[0]).toContain("`a'**b**[x](y).exe`")
  })
})

describe('whose download it is', () => {
  it('leaves harmless files alone', async () => {
    const t = setup()
    for (const name of ['photo.png', 'report.pdf']) {
      const file = t.start(name, BY_AGENT)
      file.finish()
      expect(await t.guard.refusal(file.guid, {})).toBeUndefined()
      expect(existsSync(file.path)).toBe(true)
    }
    expect(await t.guard.report(AGENT, {})).toEqual([])
    expect(t.asked).toEqual([])
    expect(t.told).toEqual([])
  })

  it("leaves the user's own downloads alone", async () => {
    const t = setup()
    const file = t.start('setup.exe', BY_USER)
    file.finish()
    expect(await t.guard.report(AGENT, {})).toEqual([])
    expect(await t.guard.refusal(file.guid, {})).toBeUndefined()
    expect(existsSync(file.path)).toBe(true)
    expect(t.asked).toEqual([])
    expect(t.told).toEqual([])
  })

  it('reports a file only to the agent that started it', async () => {
    const t = setup({ accessMode: 'full' })
    t.start('setup.exe', BY_OTHER_AGENT)
    expect(await t.guard.report(AGENT, {})).toEqual([])
    expect(await t.guard.report(OTHER_AGENT, {})).toHaveLength(1)
  })

  it('has an outside program tell its user', async () => {
    const t = setup()
    const file = t.start('setup.exe', BY_OUTSIDE)
    file.finish()
    expect((await t.guard.report(OUTSIDE, {}))[0]).toContain(
      '"setup.exe" may be harmful. Tell the user so',
    )
    expect(existsSync(file.path)).toBe(true)
    expect(t.asked).toEqual([])
  })
})

describe('a download that may be his own', () => {
  /** Nothing renamed, moved, deleted, cancelled or let through. */
  const untouched = (t: ReturnType<typeof setup>, name: string) => {
    expect(readdirSync(dir)).toContain(name)
    expect(t.cancelled).toEqual([])
    expect(t.kept).toEqual([])
  }

  it('is asked about in other words, and never touched', async () => {
    for (const approved of [true, false]) {
      const t = setup()
      const file = t.start('setup.exe', UNCLEAR)
      file.hold()
      file.finish()
      await t.pending(1)
      untouched(t, 'setup.exe')
      expect(t.asked).toEqual([
        "I think this file may be harmful: setup.exe\nIt comes from files.example. Roo can't tell whether you or the agent downloaded it. May the agent use it? The file stays where it is either way.",
      ])
      const report = t.guard.report(AGENT, {})
      await t.answer(approved)
      expect((await report)[0]).toContain(
        approved ? 'lets you use it' : 'Do not open, send or use "setup.exe"',
      )
      await Bun.sleep(60)
      untouched(t, 'setup.exe')
      expect(t.tracker.get(file.guid)?.agentId).toBeUndefined()
    }
  })

  it('is only told about in Full access', async () => {
    const full = setup({ accessMode: 'full' })
    full.start('full.exe', UNCLEAR).finish()
    await full.guard.report(AGENT, {})
    expect(full.asked).toEqual([])
    expect(full.told).toEqual([
      "**Be careful:** `full.exe` may be harmful. Roo can't tell whether you or the agent started this download. Only open it if you trust where it came from.",
    ])
    untouched(full, 'full.exe')
  })

  it('stays when the chat stops, ends or is gone', async () => {
    const stopped = setup()
    stopped.start('stopped.exe', UNCLEAR).finish()
    await stopped.pending(1)
    stopped.stop.abort()
    await Bun.sleep(20)
    untouched(stopped, 'stopped.exe')

    const gone = setup()
    await gone.endRun(false)
    gone.start('gone.exe', UNCLEAR).finish()
    await Bun.sleep(20)
    untouched(gone, 'gone.exe')
  })
})

describe("a file as the agent's own", () => {
  it('is one it has surely downloaded, and he has not refused', async () => {
    const cases: [Cause, string, boolean | undefined, boolean][] = [
      [BY_AGENT, 'photo.png', undefined, true],
      [BY_AGENT, 'yes.exe', true, true],
      [BY_AGENT, 'no.exe', false, false],
      [BY_USER, 'his.png', undefined, false],
      [BY_USER, 'his.exe', undefined, false],
      [UNCLEAR, 'unclear.png', undefined, false],
      [UNCLEAR, 'unclear.exe', true, false],
      [DIRECT, 'linked.png', undefined, true],
      [DIRECT, 'linked.exe', false, false],
    ]
    for (const [cause, name, approved, own] of cases) {
      const t = setup()
      const file = t.start(name, cause)
      file.finish()
      const agentId = () => t.tracker.get(file.guid)?.agentId
      if (approved !== undefined) {
        await t.pending(1)
        expect(agentId()).toBeUndefined()
        await t.answer(approved)
      }
      await t.guard.refusal(file.guid, {})
      expect([name, agentId()]).toEqual([name, own ? AGENT : undefined])
    }
  })

  it('is never one that was blocked, and is one in Full access', async () => {
    const blocked = setup()
    const file = blocked.start('setup.exe', BY_AGENT)
    file.finish()
    const report = blocked.guard.report(AGENT, {})
    await blocked.answer(false)
    await report
    expect(blocked.tracker.get(file.guid)?.agentId).toBeUndefined()

    const full = setup({ accessMode: 'full' })
    const kept = full.start('setup.exe', BY_AGENT)
    kept.finish()
    await full.guard.report(AGENT, {})
    expect(full.tracker.get(kept.guid)?.agentId).toBe(AGENT)
  })
})

describe('a download that starts after the run has ended', () => {
  for (const accessMode of ['auto', 'manual'] as const) {
    it(`${accessMode}: is asked about in the same chat`, async () => {
      const fixture = setup({ accessMode })
      await fixture.endRun()
      const kept = fixture.start('late.exe', BY_AGENT)
      kept.finish()
      const [question] = await fixture.pending(1)
      expect(question).toMatchObject({ conversationId: 'c1', kind: 'approval' })
      fixture.broker.answer(question.id, { approved: true })
      await Bun.sleep(20)
      expect(existsSync(kept.path)).toBe(true)

      const refused = fixture.start('other.exe', BY_AGENT)
      refused.finish()
      const [second] = await fixture.pending(1)
      fixture.broker.answer(second.id, { approved: false })
      await Bun.sleep(20)
      expect(existsSync(refused.path)).toBe(false)
    })
  }

  it('is asked about again when the run ended with the question open', async () => {
    const fixture = setup()
    const file = fixture.start('setup.exe', BY_AGENT)
    file.finish()
    const [first] = await fixture.pending(1)
    await fixture.endRun()
    const [again] = await fixture.pending(1)
    expect(again.id).not.toBe(first.id)
    expect(existsSync(`${file.path}.unconfirmed`)).toBe(true)
    fixture.broker.answer(again.id, { approved: false })
    await Bun.sleep(20)
    expect(existsSync(file.path)).toBe(false)
  })

  it('is kept and told in Full access', async () => {
    const fixture = setup({ accessMode: 'full' })
    await fixture.endRun()
    const file = fixture.start('late.exe', BY_AGENT)
    file.finish()
    await Bun.sleep(20)
    expect(fixture.asked).toEqual([])
    expect(fixture.told).toHaveLength(1)
    expect(existsSync(file.path)).toBe(true)
  })

  it('is told once in the result of the scheduled task, without a run of its chat', async () => {
    const t = setup({ accessMode: 'full', isTask: true })
    await t.endRun()
    const late = t.start('setup.exe', BY_AGENT)
    late.finish()
    await Bun.sleep(30)
    expect(t.toldTask).toEqual([TASK_WARNING])
    expect(t.told).toEqual([])
    expect(t.asked).toEqual([])
    expect(existsSync(late.path)).toBe(true)

    t.start('second.exe', UNCLEAR).finish()
    await Bun.sleep(30)
    expect(t.toldTask[1]).toContain(
      "Roo can't tell whether you or the agent started this download.",
    )
    expect(t.toldTask).toHaveLength(2)
  })

  it('is told when it starts between Stop and the end of the task', async () => {
    const t = setup({ accessMode: 'full', isTask: true })
    t.live.delete(AGENT)
    t.start('setup.exe', BY_AGENT).finish()
    await Bun.sleep(20)
    expect(t.toldTask).toEqual([])
    await t.endRun()
    await Bun.sleep(80)
    expect(t.toldTask).toEqual([TASK_WARNING])
  })

  it('is told when the task ends while the file is put in place', async () => {
    const t = setup({
      accessMode: 'full',
      isTask: true,
      // The run is over by now, so nobody reads its chat.
      tell: () => {
        void t.endRun()
        return false
      },
    })
    t.start('setup.exe', BY_AGENT).finish()
    await Bun.sleep(80)
    expect(t.toldTask).toEqual([TASK_WARNING])
  })

  it('is not kept in Auto when the chat is gone, but is in Full access', async () => {
    for (const accessMode of ['auto', 'full'] as const) {
      const fixture = setup({ accessMode })
      await fixture.endRun(false)
      const file = fixture.start('late.exe', BY_AGENT)
      file.finish()
      await Bun.sleep(20)
      expect(existsSync(file.path)).toBe(accessMode === 'full')
    }
  })
})

describe('a download that starts after the chat was deleted', () => {
  for (const [accessMode, cause, stays] of [
    ['auto', BY_AGENT, false],
    ['manual', BY_AGENT, false],
    ['full', BY_AGENT, true],
    ['auto', UNCLEAR, true],
    ['manual', DIRECT, true],
    ['full', UNCLEAR, true],
  ] as const) {
    const what = `${cause === BY_AGENT ? "the agent's" : 'unclear'} in ${accessMode}`
    it(`${what}: ${stays ? 'stays' : 'is not kept'}, without a question`, async () => {
      for (const deletedFirst of [true, false]) {
        const t = setup({ accessMode })
        // The download may begin in the middle of the deletion too.
        t.live.delete(AGENT)
        const early = deletedFirst ? undefined : t.start('late.exe', cause)
        await t.guard.forget('c1', AGENT, accessMode)
        const file = early ?? t.start('late.exe', cause)
        file.finish()
        await Bun.sleep(150)
        expect(existsSync(file.path)).toBe(stays)
        expect(t.asked).toEqual([])
        expect(t.told).toEqual([])
        expect(t.ended).toEqual([[AGENT, true]])
      }
    })
  }
})

describe('a question that a restart cuts off', () => {
  /** A server that dies with the question open, and the next one. */
  async function restart(
    options: { arrived?: boolean; saved?: boolean; cause?: Cause } = {},
  ) {
    const { arrived = true, saved = true, cause = BY_AGENT } = options
    const questions = join(dir, 'questions', 'open.json')
    const before = setup({ saved })
    const file = before.start('setup.exe', cause)
    if (arrived) file.finish()
    await before.pending(1)
    const written = arrived && cause === BY_AGENT ? '.unconfirmed' : 'setup.exe'
    while (saved && !readFileSync(questions, 'utf8').includes(written)) {
      await Bun.sleep(5)
    }
    const next = setup()
    const notes: string[] = []
    const tell = (chat = true) =>
      next.guard.tellCutOff(async (conversationId, text) => {
        if (chat) notes.push(`${conversationId}: ${text}`)
        return chat
      })
    return { file, next, notes, tell, waiting: `${file.path}.unconfirmed` }
  }

  for (const approved of [true, false]) {
    it(`is asked again in the next run (${approved ? 'yes' : 'no'})`, async () => {
      const { file, next, waiting } = await restart()
      expect(existsSync(waiting)).toBe(true)
      expect(existsSync(file.path)).toBe(false)
      next.guard.askAgain('c2', OTHER_AGENT)
      next.guard.askAgain('c1', AGENT)
      const report = next.guard.report(AGENT, {})
      await next.answer(approved)
      await report
      expect(next.asked).toHaveLength(1)
      expect(existsSync(waiting)).toBe(false)
      expect(existsSync(file.path)).toBe(approved)

      // Answered: the start after this one has nothing to ask.
      await Bun.sleep(20)
      const third = setup()
      third.guard.askAgain('c1', AGENT)
      await Bun.sleep(20)
      expect(third.asked).toEqual([])
    })
  }

  it('leaves a note once, deletes nothing, and can still be asked', async () => {
    const { next, notes, tell, waiting } = await restart()
    await tell()
    await tell()
    expect(notes).toHaveLength(1)
    expect(notes[0]).toStartWith('c1: Roo was restarted while it was asking')
    expect(notes[0]).toContain('`setup.exe.unconfirmed`')
    expect(existsSync(waiting)).toBe(true)
    next.guard.askAgain('c1', AGENT)
    expect(await next.pending(1)).toHaveLength(1)
  })

  it('takes the waiting file with it when the chat is gone', async () => {
    for (const how of ['at start', 'later'] as const) {
      const { next, tell, waiting } = await restart()
      if (how === 'at start') await tell(false)
      else {
        await tell()
        expect(existsSync(waiting)).toBe(true)
        await next.guard.forget('c2', OTHER_AGENT)
        expect(existsSync(waiting)).toBe(true)
        await next.guard.forget('c1', AGENT)
      }
      expect(existsSync(waiting)).toBe(false)
      next.guard.askAgain('c1', AGENT)
      await Bun.sleep(20)
      expect(next.asked).toEqual([])
    }
  })

  it('leaves a file that may be his when the chat is gone', async () => {
    const { file, next, tell } = await restart({ cause: UNCLEAR })
    next.guard.askAgain('c1', AGENT)
    expect((await next.pending(1))[0].question).toContain("Roo can't tell")
    await next.answer(false)
    await Bun.sleep(20)
    expect(existsSync(file.path)).toBe(true)

    const again = await restart({ cause: UNCLEAR })
    await again.tell(false)
    await tell(false)
    expect(existsSync(again.file.path)).toBe(true)
  })

  it('never touches a file that is not surely the downloaded one', async () => {
    const { next, notes, tell, waiting } = await restart()
    rmSync(waiting)
    writeFileSync(waiting, "the user's")
    await tell()
    next.guard.askAgain('c1', AGENT)
    await Bun.sleep(20)
    expect(notes).toEqual([])
    expect(next.asked).toEqual([])
    expect(readFileSync(waiting, 'utf8')).toBe("the user's")
  })

  it('only warns when the file had not arrived', async () => {
    const { next, notes, tell } = await restart({ arrived: false })
    await tell()
    expect(notes[0]).toContain('may be in your download folder')
    next.guard.askAgain('c1', AGENT)
    await Bun.sleep(20)
    expect(next.asked).toEqual([])
    expect(next.told).toEqual([])
  })

  it('leaves no trace on disk of an incognito chat', async () => {
    const { notes, tell } = await restart({ saved: false })
    expect(existsSync(join(dir, 'questions'))).toBe(false)
    await tell()
    expect(notes).toEqual([])
  })
})

describe("the browser's own warning", () => {
  it('is passed in Auto and Manual only after a yes', async () => {
    for (const accessMode of ['auto', 'manual'] as const) {
      const t = setup({ accessMode })
      const file = t.start('setup.exe', BY_AGENT)
      file.hold()
      const report = t.guard.report(AGENT, {})
      await Bun.sleep(60)
      expect(t.kept).toEqual([])
      await t.answer(true)
      await report
      await Bun.sleep(5)
      expect(t.kept).toContain(file.guid)
    }
  })

  it('is never passed after a no or a Stop', async () => {
    const no = setup()
    no.start('setup.exe', BY_AGENT).hold()
    const report = no.guard.report(AGENT, {})
    await no.answer(false)
    await report

    const stopped = setup()
    stopped.start('setup.exe', BY_AGENT).hold()
    while (stopped.broker.list().length === 0) await Bun.sleep(5)
    stopped.stop.abort()
    while (stopped.cancelled.length === 0) await Bun.sleep(5)

    for (const t of [no, stopped]) {
      expect(t.kept).toEqual([])
      expect(t.cancelled).toHaveLength(1)
    }
  })

  it('is passed in Full access, for a harmless name too', async () => {
    const t = setup({ accessMode: 'full' })
    const program = t.start('setup.exe', BY_AGENT)
    program.hold()
    const photo = t.start('photo.png', BY_AGENT)
    photo.hold()
    await Bun.sleep(60)
    expect(t.kept).toContain(program.guid)
    expect(t.kept).toContain(photo.guid)
    // The browser was holding the picture, so the user hears about it.
    expect(t.told).toHaveLength(2)
    expect(t.asked).toEqual([])
  })

  it("is left alone for the user's own and for unknown downloads", async () => {
    const t = setup({ accessMode: 'full' })
    for (const name of ['setup.exe', 'photo.png']) {
      t.start(name, BY_USER).hold()
      t.start(name, UNCLEAR).hold()
    }
    await Bun.sleep(900)
    expect(t.kept).toEqual([])
    expect(t.cancelled).toEqual([])
  })
})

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
import { tabOwnershipOf } from '@roo/browser-core/core/tab-ownership'
import {
  DownloadTracker,
  downloadTiming,
} from '@roo/browser-mcp/tools/downloads-tracker'
import { AskUserBroker } from '../../../src/lib/ask-user/ask-user-broker'
import { lateDownloads } from '../../../src/lib/risky-downloads/download-owners'
import { OpenQuestions } from '../../../src/lib/risky-downloads/open-questions'
import {
  type DownloadRun,
  RiskyDownloads,
} from '../../../src/lib/risky-downloads/risky-downloads'

type Handler = (event: Record<string, unknown>) => void

const AGENT = 'conversation:c1'
const OTHER_AGENT = 'conversation:c2'
const OUTSIDE = 'mcp:client'
const AGENT_TAB = 1
const OTHER_AGENT_TAB = 2
const OUTSIDE_TAB = 3
const USER_TAB = 9

let dir: string
const heldAfterMs = downloadTiming.heldAfterMs
const { watchMs, settleMs, noticeMs } = lateDownloads
beforeEach(() => {
  Object.assign(lateDownloads, { settleMs: 1, noticeMs: 1 })
  downloadTiming.heldAfterMs = 20
  dir = mkdtempSync(join(tmpdir(), 'roo-risky-'))
})
afterEach(() => {
  downloadTiming.heldAfterMs = heldAfterMs
  Object.assign(lateDownloads, { watchMs, settleMs, noticeMs })
  rmSync(dir, { recursive: true, force: true })
})

function setup(options: Partial<DownloadRun> = {}) {
  const handlers = new Map<string, Handler>()
  const fire = (event: string, payload: Record<string, unknown>) =>
    handlers.get(event)?.(payload)
  const cancelled: string[] = []
  const kept: string[] = []
  const tracker = new DownloadTracker(
    {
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
    } as never,
    () => 0,
    (frameId) => Number(frameId) || undefined,
  )
  /** The user's hand in a tab: call it as if they clicked or typed there. */
  const touch = new Map<number, () => void>()
  const session = {
    watchUserInput: async (pageId: number, onInput: () => void) => {
      touch.set(pageId, onInput)
      return () => touch.delete(pageId)
    },
    pageOfFrame: async (frameId: string) =>
      frameId.startsWith('frame-in-')
        ? { targetId: frameId.slice(9), tabId: Number(frameId.slice(9)) }
        : undefined,
    pages: {
      list: async () => [1, 2, 3, 4, 5, 6, 9].map((id) => ({ pageId: id })),
      getInfo: (pageId: number) => ({
        pageId,
        tabId: pageId,
        targetId: String(pageId),
      }),
      getInfoByTarget: (targetId: string) => ({
        pageId: Number(targetId),
        tabId: Number(targetId),
        targetId,
      }),
    },
    pageUi: {
      supported: true,
      ensureTargetDiscovery: async () => {},
      // The agent's tab opened tab 4, which opened tab 5; the user's opened 6.
      recentPopups: () => [
        { targetId: '4', openerPageId: AGENT_TAB },
        { targetId: '5', openerPageId: 4 },
        { targetId: '6', openerPageId: USER_TAB },
      ],
    },
  } as unknown as BrowserSession
  const claim = (tabId: number, id: string) =>
    tabOwnershipOf(session).claim(tabId, { id, label: id })
  claim(AGENT_TAB, AGENT)
  claim(OTHER_AGENT_TAB, OTHER_AGENT)
  claim(OUTSIDE_TAB, OUTSIDE)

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
  const stop = new AbortController()
  const run = (conversationId: string): DownloadRun => ({
    conversationId,
    accessMode: 'auto',
    startedAt: 0,
    attended: true,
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
    await guard.owners.watchAfter(AGENT, {
      accessMode: options.accessMode ?? 'auto',
      startedAt: options.startedAt ?? 0,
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
  /** A page in `tabId` starts a download; `finish` puts the file on disk. */
  const start = (name: string, frame: number | string, url?: string) => {
    const guid = `g${next++}`
    const path = join(dir, name)
    fire('downloadWillBegin', {
      guid,
      frameId: String(frame),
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
    endRun,
    guard,
    kept,
    live,
    pending,
    session,
    start,
    stop,
    told,
    touch,
    tracker,
  }
}

describe('Auto and Manual', () => {
  for (const accessMode of ['auto', 'manual'] as const) {
    it(`${accessMode}: a yes keeps the file`, async () => {
      const t = setup({ accessMode })
      const file = t.start('setup.exe', AGENT_TAB)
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
      const file = t.start('setup.exe', AGENT_TAB)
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
    const file = t.start('setup.exe', AGENT_TAB)
    const report = t.guard.report(AGENT, {})
    await t.answer(false)
    expect((await report)[0]).toContain('was not downloaded')
    expect(t.cancelled).toEqual([file.guid])
  })

  it('shows the whole double ending', async () => {
    const t = setup()
    t.start('invoice.pdf.exe', AGENT_TAB)
    const report = t.guard.report(AGENT, {})
    await t.answer(false)
    await report
    expect(t.asked[0]).toContain('invoice.pdf.exe')
  })

  it('names the site for a file the page made itself', async () => {
    const t = setup()
    t.start('made.command', AGENT_TAB, 'blob:https://app.example/1-2-3')
    const report = t.guard.report(AGENT, {})
    await t.answer(false)
    await report
    expect(t.asked[0]).toContain('It comes from app.example.')
  })

  it('takes a yes for that one download only', async () => {
    const t = setup()
    t.start('setup.exe', AGENT_TAB, 'https://git.example/good/setup.exe')
    const first = t.guard.report(AGENT, {})
    await t.answer(true)
    await first
    for (const url of [
      'https://git.example/evil/setup.exe',
      'https://git.example/good/setup.exe',
    ]) {
      const file = t.start('setup.exe', AGENT_TAB, url)
      file.finish()
      const report = t.guard.report(AGENT, {})
      await t.answer(false)
      expect((await report)[0]).toContain('the user said no')
      expect(existsSync(file.path)).toBe(false)
    }
    expect(t.asked).toHaveLength(3)
  })

  it('keeps a file of the user that has taken the name meanwhile', async () => {
    for (const approved of [false, true]) {
      const t = setup()
      const file = t.start('setup.exe', AGENT_TAB)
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
    const file = t.start('setup.exe', AGENT_TAB)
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
    const file = t.start('setup.exe', AGENT_TAB)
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
    const file = t.start('setup.exe', AGENT_TAB)
    file.finish()
    while (t.broker.list().length === 0) await Bun.sleep(5)
    t.broker.withdrawConversation('c1')
    await Bun.sleep(20)
    expect(existsSync(file.path)).toBe(false)
  })

  it('hands back before a client gives up, then gives the answer', async () => {
    const t = setup()
    const file = t.start('setup.exe', AGENT_TAB)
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

  it('does not hang where nobody can answer: the file is not kept', async () => {
    const t = setup({ attended: false })
    const file = t.start('setup.exe', AGENT_TAB)
    file.finish()
    expect((await t.guard.report(AGENT, {}))[0]).toContain(
      'nobody is there to say whether they want it',
    )
    expect(existsSync(file.path)).toBe(false)
    expect(t.asked).toEqual([])
  })
})

describe('Full access', () => {
  it('keeps the file, asks nothing and says so in the chat', async () => {
    const t = setup({ accessMode: 'full' })
    const file = t.start('setup.exe', AGENT_TAB)
    file.finish()
    expect(await t.guard.report(AGENT, {})).toEqual([
      '"setup.exe" may be harmful. Roo has told the user so in the chat.',
    ])
    expect(existsSync(file.path)).toBe(true)
    expect(t.asked).toEqual([])
    expect(t.told).toHaveLength(1)
    expect(t.told[0]).toContain('`setup.exe` may be harmful')
  })

  it('leaves telling to the final answer when nobody is watching', async () => {
    const t = setup({ accessMode: 'full', attended: false })
    t.start('setup.exe', AGENT_TAB).finish()
    expect((await t.guard.report(AGENT, {}))[0]).toContain(
      'Say so in your final answer',
    )
  })

  it('does not let a file name format the message', async () => {
    const t = setup({ accessMode: 'full' })
    t.start('a`**b**[x](y).exe', AGENT_TAB)
    await t.guard.report(AGENT, {})
    expect(t.told[0]).toContain("`a'**b**[x](y).exe`")
  })
})

describe('whose download it is', () => {
  it('leaves harmless files alone', async () => {
    const t = setup()
    for (const name of ['photo.png', 'report.pdf']) {
      const file = t.start(name, AGENT_TAB)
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
    const file = t.start('setup.exe', USER_TAB)
    file.finish()
    expect(await t.guard.report(AGENT, {})).toEqual([])
    expect(await t.guard.refusal(file.guid, {})).toBeUndefined()
    expect(existsSync(file.path)).toBe(true)
    expect(t.asked).toEqual([])
    expect(t.told).toEqual([])
  })

  it('reports a file only to the agent that started it', async () => {
    const t = setup({ accessMode: 'full' })
    t.start('setup.exe', OTHER_AGENT_TAB)
    expect(await t.guard.report(AGENT, {})).toEqual([])
    expect(await t.guard.report(OTHER_AGENT, {})).toHaveLength(1)
  })

  it('follows frames and opened tabs back to the agent', async () => {
    for (const frame of [`frame-in-${AGENT_TAB}`, 4, 5, 'frame-in-5']) {
      const t = setup({ accessMode: 'full' })
      t.start('setup.exe', frame)
      expect(await t.guard.report(AGENT, {})).toHaveLength(1)
    }
    const t = setup({ accessMode: 'full' })
    t.start('setup.exe', 6)
    t.start('setup.exe', `frame-in-${USER_TAB}`)
    expect(await t.guard.report(AGENT, {})).toEqual([])
  })

  it('never guesses from the time: two busy agents, a file from nowhere', async () => {
    const t = setup({ attended: false })
    const report = t.guard.report(AGENT, {})
    const files = [USER_TAB, 'somewhere', 6].map((frame, index) =>
      t.start(`mine-${index}.dmg`, frame),
    )
    for (const file of files) file.finish()
    expect(await report).toEqual([])
    await Bun.sleep(900)
    expect(await t.guard.report(AGENT, {})).toEqual([])
    expect(await t.guard.report(OTHER_AGENT, {})).toEqual([])
    for (const file of files) expect(existsSync(file.path)).toBe(true)
    expect(t.told).toEqual([])
  })

  it('counts a target that a script opened itself', async () => {
    const t = setup({ accessMode: 'full' })
    t.guard.owners.noteOpened(AGENT, 'opened-by-the-script')
    t.start('setup.exe', 'opened-by-the-script')
    t.start('other.exe', 'opened-by-someone')
    expect(await t.guard.report(AGENT, {})).toHaveLength(1)
    expect(t.told[0]).toContain('setup.exe')
  })

  it("counts the one file a script sent the user's tab to", async () => {
    const t = setup({ accessMode: 'full' })
    t.start('before.exe', USER_TAB)
    const isDownload = t.guard.owners.noteSending(AGENT)
    t.start('sent.exe', USER_TAB)
    t.start('elsewhere.exe', 6)
    isDownload(String(USER_TAB))
    expect(await t.guard.report(AGENT, {})).toHaveLength(1)
    expect(t.told).toHaveLength(1)
    expect(t.told[0]).toContain('sent.exe')

    // Two from the same place: nothing says which one it was.
    const again = t.guard.owners.noteSending(AGENT)
    t.start('one.exe', USER_TAB)
    t.start('two.exe', USER_TAB)
    again(String(USER_TAB))
    await Bun.sleep(900)
    expect(await t.guard.report(AGENT, {})).toEqual([])
  })

  it('leaves a tab of an earlier run to the user, until this run works in it', async () => {
    const t = setup({ startedAt: Date.now() + 5 })
    await Bun.sleep(10)
    const mine = t.start('mine.exe', AGENT_TAB)
    mine.finish()
    await Bun.sleep(30)
    expect(await t.guard.report(AGENT, {})).toEqual([])
    expect(existsSync(mine.path)).toBe(true)

    const caller = { id: AGENT, label: AGENT }
    tabOwnershipOf(t.session).checkDrive(AGENT_TAB, caller)
    t.start('agents.exe', AGENT_TAB)
    expect(await t.pending(1)).toHaveLength(1)
  })

  it('has an outside program tell its user', async () => {
    const t = setup()
    const file = t.start('setup.exe', OUTSIDE_TAB)
    file.finish()
    expect((await t.guard.report(OUTSIDE, {}))[0]).toContain(
      '"setup.exe" may be harmful. Tell the user so',
    )
    expect(existsSync(file.path)).toBe(true)
    expect(t.asked).toEqual([])
  })
})

describe('a download that starts after the run has ended', () => {
  for (const accessMode of ['auto', 'manual'] as const) {
    it(`${accessMode}: is asked about in the same chat`, async () => {
      const fixture = setup({ accessMode })
      await fixture.endRun()
      const kept = fixture.start('late.exe', AGENT_TAB)
      kept.finish()
      const [question] = await fixture.pending(1)
      expect(question).toMatchObject({ conversationId: 'c1', kind: 'approval' })
      fixture.broker.answer(question.id, { approved: true })
      await Bun.sleep(20)
      expect(existsSync(kept.path)).toBe(true)

      const refused = fixture.start('other.exe', AGENT_TAB)
      refused.finish()
      const [second] = await fixture.pending(1)
      fixture.broker.answer(second.id, { approved: false })
      await Bun.sleep(20)
      expect(existsSync(refused.path)).toBe(false)
    })
  }

  it('is asked about again when the run ended with the question open', async () => {
    const fixture = setup()
    const file = fixture.start('setup.exe', AGENT_TAB)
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

  it('comes from a page the agent opened or its tab opened', async () => {
    const fixture = setup()
    await fixture.endRun()
    fixture.start('popup.exe', 5)
    fixture.start('frame.exe', 'frame-in-1')
    expect(await fixture.pending(2)).toHaveLength(2)
  })

  it('is kept and told in Full access', async () => {
    const fixture = setup({ accessMode: 'full' })
    await fixture.endRun()
    const file = fixture.start('late.exe', AGENT_TAB)
    file.finish()
    await Bun.sleep(20)
    expect(fixture.asked).toEqual([])
    expect(fixture.told).toHaveLength(1)
    expect(existsSync(file.path)).toBe(true)
  })

  it('is not kept after a scheduled task, and the chat says why', async () => {
    const t = setup({ attended: false })
    await t.endRun()
    const late = t.start('setup.exe', AGENT_TAB)
    late.finish()
    await Bun.sleep(30)
    expect(existsSync(late.path)).toBe(false)
    expect(t.asked).toEqual([])
    expect(t.told).toEqual([
      'Roo did not keep `setup.exe`: it may be harmful, and nobody was there to say whether you want it.',
    ])
  })

  it('still counts in a tab the agent handed back at the end', async () => {
    const fixture = setup()
    tabOwnershipOf(fixture.session).mark(
      AGENT_TAB,
      { id: AGENT, label: AGENT },
      'handoff',
    )
    await fixture.endRun()
    fixture.start('late.exe', AGENT_TAB)
    expect(await fixture.pending(1)).toHaveLength(1)
  })

  it("is the user's own once they used the tab, or in another tab", async () => {
    const fixture = setup()
    await fixture.endRun()
    fixture.touch.get(AGENT_TAB)?.()
    const files = [
      fixture.start('mine.exe', AGENT_TAB),
      fixture.start('mine-too.exe', 'frame-in-1'),
      fixture.start('elsewhere.exe', USER_TAB),
    ]
    for (const file of files) file.finish()
    await Bun.sleep(900)
    expect(fixture.asked).toEqual([])
    for (const file of files) expect(existsSync(file.path)).toBe(true)
  })

  it("is the user's own when the time is over", async () => {
    lateDownloads.watchMs = 20
    const fixture = setup()
    await fixture.endRun()
    await Bun.sleep(40)
    expect(fixture.touch.size).toBe(0)
    const file = fixture.start('much-later.exe', AGENT_TAB)
    file.finish()
    await Bun.sleep(900)
    expect(fixture.asked).toEqual([])
    expect(existsSync(file.path)).toBe(true)
  })

  it('is not kept in Auto when the chat is gone, but is in Full access', async () => {
    for (const accessMode of ['auto', 'full'] as const) {
      const fixture = setup({ accessMode })
      await fixture.endRun(false)
      const file = fixture.start('late.exe', AGENT_TAB)
      file.finish()
      await Bun.sleep(20)
      expect(existsSync(file.path)).toBe(accessMode === 'full')
    }
  })

  it('is still asked about when a short run has come in between', async () => {
    const options = { startedAt: 0 }
    const fixture = setup(options)
    await fixture.endRun()
    options.startedAt = Date.now() + 1
    await Bun.sleep(5)
    fixture.live.add(AGENT)
    await fixture.endRun()
    fixture.start('late.exe', AGENT_TAB)
    expect(await fixture.pending(1)).toHaveLength(1)
  })
})

describe('a question that a restart cuts off', () => {
  /** A server that dies with the question open, and the next one. */
  async function restart(options: { arrived?: boolean; saved?: boolean } = {}) {
    const { arrived = true, saved = true } = options
    const questions = join(dir, 'questions', 'open.json')
    const before = setup({ saved })
    const file = before.start('setup.exe', AGENT_TAB)
    if (arrived) file.finish()
    await before.pending(1)
    const written = arrived ? '.unconfirmed' : 'setup.exe'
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

  it('leaves the file where it is when its chat is gone', async () => {
    const { next, tell, waiting } = await restart()
    await tell(false)
    next.guard.askAgain('c1', AGENT)
    await Bun.sleep(20)
    expect(next.asked).toEqual([])
    expect(existsSync(waiting)).toBe(true)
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
      const file = t.start('setup.exe', AGENT_TAB)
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

  it('is never passed after a no, a Stop or with nobody there', async () => {
    const no = setup()
    no.start('setup.exe', AGENT_TAB).hold()
    const report = no.guard.report(AGENT, {})
    await no.answer(false)
    await report

    const stopped = setup()
    stopped.start('setup.exe', AGENT_TAB).hold()
    while (stopped.broker.list().length === 0) await Bun.sleep(5)
    stopped.stop.abort()

    const unattended = setup({ attended: false })
    unattended.start('setup.exe', AGENT_TAB).hold()

    await Bun.sleep(60)
    for (const t of [no, stopped, unattended]) {
      expect(t.kept).toEqual([])
      expect(t.cancelled).toHaveLength(1)
    }
  })

  it('is passed in Full access, for a harmless name too', async () => {
    const t = setup({ accessMode: 'full' })
    const program = t.start('setup.exe', AGENT_TAB)
    program.hold()
    const photo = t.start('photo.png', AGENT_TAB)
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
      t.start(name, USER_TAB).hold()
      t.start(name, 'somewhere').hold()
    }
    await Bun.sleep(900)
    expect(t.kept).toEqual([])
    expect(t.cancelled).toEqual([])
  })
})

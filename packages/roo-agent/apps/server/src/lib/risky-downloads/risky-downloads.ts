/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { rm } from 'node:fs/promises'
import { basename, dirname } from 'node:path'
import { causeTiming } from '@roo/browser-core/core/download-causes'
import type { BrowserSession } from '@roo/browser-core/core/session'
import { isSameFile } from '@roo/browser-mcp/tools/downloaded-file'
import type {
  DownloadRecord,
  DownloadTracker,
} from '@roo/browser-mcp/tools/downloads-tracker'
import { pageUiOf } from '@roo/browser-mcp/tools/page-ui-notes'
import {
  mayBeHarmful,
  shownFilename,
} from '@roo/shared/constants/risky-file-types'
import type { ChatAccessMode } from '@roo/shared/schemas/agent'
import {
  type AskUserBroker,
  type AskUserResponse,
  askUserBroker,
} from '../ask-user/ask-user-broker'
import { type OpenQuestion, OpenQuestions } from './open-questions'

/**
 * What happens when an agent downloads a file that may be harmful:
 *
 *   browser reports a download -> mayBeHarmful(name)? -> who caused it?
 *     the user                  -> nothing at all
 *     agent in Full access      -> keep it, and say so in the chat
 *     agent in Auto or Manual   -> ask (the card ask_user shows)
 *                                    yes -> keep it
 *                                    no, Stop -> remove it
 *     scheduled task            -> has Full access: keep it, and say so in the
 *                                  task's result, also after the task's end
 *     chat deleted              -> nobody can answer: as with a no. In Full
 *                                  access it is kept
 *     outside program, no chat  -> keep it, and say so in the call's result
 *     run that has ended        -> the same, in a short run of the same chat
 *     not clear, agent or user  -> the same words in the chat, but the file
 *                                  stays untouched whatever the answer is
 *
 * Who caused it is decided by what led to this very download, not by whose
 * tab it was in (browser-core DownloadCauses).
 *
 * It hangs on the browser's download events rather than on tools, because a
 * click, a navigation, a script, a playbook step or a page's own timer can
 * all start one, and the real file name is only known by then. The file may
 * already be arriving while the user is asked, so it waits under a name that
 * cannot be opened, and a no deletes it. Tools wait for the answer (report,
 * refusal) before the agent gets a result. A question that a restart cuts off
 * is asked again (askAgain).
 *
 * Only here a file becomes the agent's own (DownloadRecord.agentId), which
 * lets it hand the file to a website without asking: when the agent surely
 * downloaded it, and the user has agreed or need not be asked.
 *
 * The browser may hold a file behind a warning of its own. Keeping a file
 * also releases it there (tracker.release): never one that may be the
 * user's, and never after a no.
 */

/** The conversation run a download belongs to. */
export interface DownloadRun {
  conversationId: string
  accessMode: ChatAccessMode
  startedAt: number
  /** A scheduled task, whose result is read later. */
  isTask: boolean
  /** False for an incognito chat: nothing about it is written to disk. */
  saved: boolean
  /** Stop: withdraws the question. */
  signal: AbortSignal
  /** Shows the user a message in the chat; false when that is not possible. */
  tell(markdown: string): boolean
}

/** A run that has ended, and how to say or ask something in its chat. */
export interface EndedRun {
  /** The mode the chat is in now. */
  accessMode(): ChatAccessMode
  /**
   * Runs `work` as a run of the same conversation, without any model. False
   * when that is not possible, for example because the chat was deleted.
   */
  reopen(work: () => Promise<void>): Promise<boolean>
  /**
   * For a scheduled task: adds to its result. Its chat is not shown anywhere,
   * and a run of it that only tells would count as the task still going.
   */
  tellTask?(markdown: string): void
}

/** The agent a download belongs to. */
interface DownloadOwner {
  id: string
  /** False when the user had any part in the page it came from. */
  sure: boolean
  /** The agent itself followed the link to it, in whatever page. */
  isDirect?: boolean
}

/** Overridable in tests only. */
export const lateDownloads = {
  /** Leaves an open side panel time to pick up a run that only tells. */
  noticeMs: 3_000,
  /** How long an agent may take to end after Stop. */
  stopMs: 10_000,
}

export interface RiskyDownloadsDeps {
  session: BrowserSession
  tracker: DownloadTracker
  /**
   * The live run of the owner of a tab, `outside` for a program without a
   * conversation, undefined when the owner is not working any more.
   */
  runOf(ownerId: string): DownloadRun | 'outside' | undefined
  broker?: AskUserBroker
  questions?: OpenQuestions
}

interface WaitOptions {
  signal?: AbortSignal
  budgetMs?: number
}

interface Verdict {
  kept: boolean
  /** For the agent. */
  message: string
}

/** One risky download by an agent, until its outcome has been reported. */
interface Case {
  /** Undefined: it turned out to be the user's own. */
  owner: Promise<DownloadOwner | undefined>
  verdict: Promise<Verdict | undefined>
}

interface RunAnswers {
  startedAt: number
  /** Answers already given in this run, by answerKey. */
  given: Map<string, boolean>
  /** Questions on screen in this run, shared by identical downloads. */
  open: Map<string, Promise<AskUserResponse | undefined>>
}

export class RiskyDownloads {
  private readonly cases = new Map<string, Case>()
  /** Downloads with a harmless name, until it is known whose they are. */
  private readonly harmless = new Map<string, Promise<void>>()
  /** The last run of each agent that has none now. */
  private readonly ended = new Map<string, EndedRun>()
  /** The mode each deleted chat was in. */
  private readonly gone = new Map<string, ChatAccessMode>()
  /** What the user has said in the run each agent is in. */
  private readonly answers = new Map<string, RunAnswers>()
  private readonly broker: AskUserBroker
  private readonly questions: OpenQuestions

  constructor(private readonly deps: RiskyDownloadsDeps) {
    const { tracker } = deps
    this.broker = deps.broker ?? askUserBroker
    this.questions = deps.questions ?? new OpenQuestions()
    tracker.onStart((record) => {
      const owner = this.ownerOf(record)
      if (mayBeHarmful(record.suggestedFilename)) this.open(record, owner)
      else this.passHarmless(record, owner)
    })
    tracker.onHeld((record) => {
      if (!mayBeHarmful(record.suggestedFilename)) void this.freeHeld(record)
    })
    tracker.onFile((record) => {
      const question = this.questions.get(record.guid)
      if (question) void this.questions.set(withFile(question, record))
    })
  }

  /**
   * Has the browser report downloads and the tabs pages open; needed before
   * anything can start one.
   */
  async watch(): Promise<void> {
    await Promise.all([
      this.deps.tracker.ensureEvents(),
      pageUiOf(this.deps.session)?.ensureTargetDiscovery?.(),
    ])
  }

  /**
   * A run is over. A page it worked in can still start a download for it,
   * for as long as DownloadCauses remembers what the agent did there.
   */
  runEnded(ownerId: string, run: EndedRun): void {
    this.answers.delete(ownerId)
    void this.deps.session.downloadCauses.agentEnded?.(ownerId)
    this.ended.set(ownerId, run)
    setTimeout(() => {
      if (this.ended.get(ownerId) === run) this.ended.delete(ownerId)
    }, causeTiming.forgetMs).unref()
  }

  /** The chat is gone, and with it the questions a restart had cut off. */
  async forget(
    conversationId: string,
    ownerId: string,
    mode: ChatAccessMode,
  ): Promise<void> {
    this.gone.set(ownerId, mode)
    this.ended.delete(ownerId)
    this.answers.delete(ownerId)
    await this.deps.session.downloadCauses.agentEnded?.(ownerId, true)
    for (const question of this.questions.cutOff()) {
      if (question.conversationId === conversationId) await this.drop(question)
    }
  }

  /**
   * Asks the questions of a conversation that a restart cut off, now that a
   * run of it is live. Only about files that surely are the downloaded ones.
   */
  askAgain(conversationId: string, ownerId: string): void {
    for (const question of this.questions.cutOff()) {
      if (question.conversationId !== conversationId) continue
      const run = this.deps.runOf(ownerId)
      if (!run || run === 'outside') return
      const { guid, url, name, path, file, asideFrom } = question
      if (path && isSameFile(path, file)) {
        this.questions.takeUp(guid)
        this.open(
          this.deps.tracker.restore({
            guid,
            url,
            suggestedFilename: name,
            filePath: path,
            file,
            asideFrom,
          }),
          Promise.resolve({ id: ownerId, sure: !question.unclear }),
        )
        continue
      }
      if (!path && !question.told) run.tell(cutOffMessage(question))
      void this.questions.delete(guid)
    }
  }

  /**
   * What to say, and in which conversation, about the questions a restart cut
   * off and that cannot be asked before the user goes on with the chat.
   */
  async tellCutOff(
    tell: (conversationId: string, text: string) => Promise<boolean>,
  ): Promise<void> {
    for (const question of this.questions.cutOff()) {
      const { path, file, conversationId, guid } = question
      const found = path === undefined || isSameFile(path, file)
      if (found && question.told) continue
      const told =
        found && (await tell(conversationId, cutOffMessage(question)))
      if (told && path) await this.questions.set({ ...question, told })
      else if (told || !found) await this.questions.delete(guid)
      else await this.drop(question)
    }
  }

  /** Nobody is left to answer: as with a no, only Roo's own copy goes. */
  private async drop(question: OpenQuestion): Promise<void> {
    const { guid, path, asideFrom, file } = question
    if (path && asideFrom && isSameFile(path, file)) {
      await rm(path).catch(() => undefined)
    }
    await this.questions.delete(guid)
  }

  /**
   * What to add to the result of a call by `ownerId`: the outcome of each of
   * its risky downloads, once. Waits for the user's answer.
   */
  async report(ownerId: string, options: WaitOptions): Promise<string[]> {
    const messages: string[] = []
    for (const [guid, entry] of [...this.cases]) {
      if ((await entry.owner)?.id !== ownerId) continue
      const message = await this.outcome(guid, entry, options)
      if (message) messages.push(message.text)
    }
    return messages
  }

  /** Why the download `guid` may not be used, or undefined when it may. */
  async refusal(
    guid: string,
    options: WaitOptions,
  ): Promise<string | undefined> {
    await this.harmless.get(guid)
    const entry = this.cases.get(guid)
    if (!entry) return undefined
    const verdict = await within(entry.verdict, options)
    if (verdict === 'waiting') return this.stillWaiting(guid)
    if (!verdict || verdict.kept) return undefined
    this.cases.delete(guid)
    return verdict.message
  }

  private async outcome(
    guid: string,
    entry: Case,
    options: WaitOptions,
  ): Promise<{ text: string } | undefined> {
    const verdict = await within(entry.verdict, options)
    if (verdict === 'waiting') return { text: this.stillWaiting(guid) }
    // Another call may have reported it while this one waited.
    if (!this.cases.delete(guid) || !verdict) return undefined
    return { text: verdict.message }
  }

  private stillWaiting(guid: string): string {
    const name = shownFilename(
      this.deps.tracker.get(guid)?.suggestedFilename ?? '',
    )
    return `Roo is asking the user whether to keep ${quote(name)}, because it may be harmful, and they have not answered yet. Call downloads action="wait" with guid "${guid}" now to keep waiting. Do not download it again.`
  }

  /** Undefined: it is the user's own. */
  private async ownerOf(
    record: DownloadRecord,
  ): Promise<DownloadOwner | undefined> {
    const cause = await this.deps.session.downloadCauses.causeOf(record.guid)
    return cause.by === 'user'
      ? undefined
      : {
          id: cause.agentId,
          sure: cause.by === 'agent',
          isDirect: cause.by === 'unclear' && cause.agentDid === 'direct',
        }
  }

  private passHarmless(
    record: DownloadRecord,
    owner: Promise<DownloadOwner | undefined>,
  ): void {
    const passed = owner.then((found) => {
      if (found?.sure || found?.isDirect) record.agentId = found.id
      this.harmless.delete(record.guid)
    })
    this.harmless.set(record.guid, passed)
  }

  private open(
    record: DownloadRecord,
    owner: Promise<DownloadOwner | undefined>,
  ): void {
    const verdict = owner.then((found) => found && this.decide(record, found))
    void verdict
      .catch(() => undefined)
      .then(() => this.questions.delete(record.guid))
    this.cases.set(record.guid, { owner, verdict })
    void owner.then((found) => {
      if (!found) this.cases.delete(record.guid)
    })
  }

  /**
   * A file with a harmless name that the browser holds all the same, such as
   * one fetched over an insecure connection. Where nothing is asked, the
   * agent's download goes on and the user is told; in Auto and Manual the
   * browser's own warning keeps waiting for the user.
   */
  private async freeHeld(record: DownloadRecord): Promise<void> {
    const owner = await this.ownerOf(record)
    if (!owner?.sure) return
    const run = this.deps.runOf(owner.id)
    if (!run || (run !== 'outside' && run.accessMode !== 'full')) return
    if (await this.deps.tracker.release(record.guid)) {
      this.open(record, Promise.resolve(owner))
    }
  }

  private async decide(
    record: DownloadRecord,
    owner: DownloadOwner,
  ): Promise<Verdict | undefined> {
    const run = this.deps.runOf(owner.id)
    if (run) return await this.decideIn(run, record, owner)
    if (this.gone.has(owner.id)) return await this.decideGone(record, owner)
    const ended = await this.endOf(owner.id)
    if (this.deps.runOf(owner.id) || this.gone.has(owner.id)) {
      return await this.decide(record, owner)
    }
    return ended && (await this.decideLate(record, owner, ended))
  }

  /** A run that was just stopped has not ended yet, but is not live either. */
  private async endOf(ownerId: string): Promise<EndedRun | undefined> {
    const deadline = Date.now() + lateDownloads.stopMs
    while (!this.ended.has(ownerId) && Date.now() < deadline) {
      await Bun.sleep(50)
      if (this.deps.runOf(ownerId) || this.gone.has(ownerId)) break
    }
    return this.ended.get(ownerId)
  }

  /** The chat is deleted, so nobody can be asked or told any more. */
  private async decideGone(
    record: DownloadRecord,
    owner: DownloadOwner,
  ): Promise<undefined> {
    if (!owner.sure) return undefined
    if (this.gone.get(owner.id) === 'full') await this.keep(record, owner)
    else await this.deps.tracker.discard(record.guid)
    return undefined
  }

  /** The run is over: in a short run of the same chat. */
  private async decideLate(
    record: DownloadRecord,
    owner: DownloadOwner,
    ended: EndedRun,
  ): Promise<Verdict | undefined> {
    if (ended.tellTask && ended.accessMode() === 'full') {
      await this.keep(record, owner)
      ended.tellTask(fullAccessMessage(record, owner, true))
      return undefined
    }
    let verdict: Verdict | undefined
    let begun = false
    const reopened = await ended.reopen(async () => {
      const run = this.deps.runOf(owner.id)
      if (!run) return
      begun = true
      verdict = await this.decideIn(run, record, owner)
      if (run !== 'outside' && run.accessMode === 'full') {
        await Bun.sleep(lateDownloads.noticeMs)
      }
    })
    if (begun) return verdict
    // The user may have gone on with the chat just now, or deleted it.
    if (!reopened && (this.deps.runOf(owner.id) || this.gone.has(owner.id))) {
      return await this.decide(record, owner)
    }
    if (ended.accessMode() === 'full') return undefined
    return await this.remove(record, owner, 'The file was not kept.')
  }

  private async decideIn(
    run: DownloadRun | 'outside',
    record: DownloadRecord,
    owner: DownloadOwner,
  ): Promise<Verdict | undefined> {
    const name = shownFilename(record.suggestedFilename)
    const { sure } = owner
    const maybeHis = sure
      ? ''
      : ' It is not clear whether you or the user started this download.'
    if (run === 'outside') {
      await this.keep(record, owner)
      return {
        kept: true,
        message: `${quote(name)} may be harmful.${maybeHis} Tell the user so, and that they should only open it if they trust where it came from.`,
      }
    }
    if (run.accessMode === 'full') {
      await this.keep(record, owner)
      const { isTask } = run
      const told = run.tell(fullAccessMessage(record, owner, isTask))
      if (!told && this.isOver(run, owner.id)) {
        // The run ended while the file was put in place: say it there.
        return await this.decide(record, owner)
      }
      return {
        kept: true,
        message: told
          ? `${quote(name)} may be harmful.${maybeHis} Roo has told the user so in the ${isTask ? "task's result" : 'chat'}.`
          : `${quote(name)} may be harmful.${maybeHis} Say so in your final answer, and that the user should only open it if they trust where it came from.`,
      }
    }

    const state = this.answersIn(owner.id, run)
    const key = answerKey(record, sure)
    let approved = state.given.get(key)
    let theirNote = ''
    if (approved === undefined) {
      const answer = await this.ask(record, name, run, sure, key, state)
      if (!answer && !run.signal.aborted && this.isOver(run, owner.id)) {
        // The run ended by itself with the question open: ask again.
        return await this.decide(record, owner)
      }
      if (answer?.kind === 'approval') {
        approved = answer.approved
        theirNote = note(answer)
        state.given.set(key, approved)
      }
    }
    if (approved) {
      await this.keep(record, owner)
      return {
        kept: true,
        message: `The user was told that ${quote(name)} may be harmful and ${sure ? 'still wants it' : 'lets you use it'}.${theirNote}`,
      }
    }
    const because =
      approved === false
        ? `the user said no. Do not try to get it another way or ask again; continue without it, or say what you could not do.${theirNote}`
        : 'the question about it was closed without an answer. Continue without it.'
    return await this.remove(
      record,
      owner,
      sure
        ? `${quote(name)} was not downloaded: it may be harmful, and ${because}`
        : `Do not open, send or use ${quote(name)}: it may be harmful, and ${because} The file was left alone, because it may be the user's own download.`,
    )
  }

  private isOver({ startedAt }: DownloadRun, ownerId: string): boolean {
    const now = this.deps.runOf(ownerId)
    return !now || now === 'outside' || now.startedAt !== startedAt
  }

  /** What the user has said earlier in this run; it holds until its end. */
  private answersIn(ownerId: string, run: DownloadRun): RunAnswers {
    let answers = this.answers.get(ownerId)
    if (answers?.startedAt !== run.startedAt) {
      answers = {
        startedAt: run.startedAt,
        given: new Map(),
        open: new Map(),
      }
      this.answers.set(ownerId, answers)
    }
    return answers
  }

  /**
   * The user's answer about this file; undefined when the question closed
   * without one. A yes says nothing about another file, even from the same
   * site. A file that may be the user's own is only asked about, not touched.
   * A second identical download in the same run waits on the same question.
   */
  private async ask(
    record: DownloadRecord,
    name: string,
    run: DownloadRun,
    sure: boolean,
    key: string,
    state: RunAnswers,
  ): Promise<AskUserResponse | undefined> {
    const { conversationId, signal } = run
    const { guid, url, suggestedFilename } = record
    if (run.saved) {
      await this.questions.set(
        withFile(
          {
            guid,
            conversationId,
            url,
            name: suggestedFilename,
            ...(!sure && { unclear: true }),
          },
          record,
        ),
      )
    }
    if (sure) await this.deps.tracker.setAside(guid)
    let pending = state.open.get(key)
    if (!pending) {
      const site = siteOf(url)
      pending = this.broker
        .ask(
          {
            conversationId,
            kind: 'approval',
            question: `I think this file may be harmful: ${name}\n${site ? `It comes from ${site}. ` : ''}${
              sure
                ? 'Do you still want to download it?'
                : "Roo can't tell whether you or the agent downloaded it. May the agent use it? The file stays where it is either way."
            }`,
          },
          signal,
        )
        .answer.catch(() => undefined)
      state.open.set(key, pending)
      void pending.finally(() => {
        if (state.open.get(key) === pending) state.open.delete(key)
      })
    }
    return await pending
  }

  private async keep(
    record: DownloadRecord,
    { id, sure }: DownloadOwner,
  ): Promise<void> {
    if (!sure) return
    record.agentId = id
    await this.deps.tracker.putBack(record.guid)
    void this.deps.tracker.release(record.guid)
  }

  private async remove(
    record: DownloadRecord,
    owner: DownloadOwner,
    message: string,
  ): Promise<Verdict> {
    if (!owner.sure) return { kept: false, message }
    const { filePath } = record
    const outcome = await this.deps.tracker.discard(record.guid)
    if (outcome === 'removed') return { kept: false, message }
    const run = this.deps.runOf(owner.id)
    if (outcome === 'gone') {
      const file = shownFilename(record.suggestedFilename)
      if (run && run !== 'outside') {
        run.tell(
          `**Be careful:** ${code(file)} may be harmful, and it is no longer where it was downloaded to. If you have moved it, delete it, or only open it if you trust where it came from.`,
        )
      }
      return {
        kept: false,
        message: `Do not use ${quote(file)}: it may be harmful and the user has not agreed to it. Roo could not remove it, because it is no longer at ${filePath}; the user may have moved it. Continue without it.`,
      }
    }
    const name = shownFilename(record.suggestedFilename)
    const where = record.filePath
      ? ` There is a file at ${record.filePath}, but Roo is not sure that it is the one that was downloaded.`
      : ''
    if (run && run !== 'outside') {
      run.tell(
        `**Be careful:** Roo could not remove ${code(name)}, which may be harmful.${where} Look at it before you open it.`,
      )
    }
    return {
      kept: false,
      message: `Roo could not remove ${quote(name)}, which may be harmful and which the user has not agreed to.${where} Tell the user it may still be in their download folder and should not be opened.`,
    }
  }
}

function fullAccessMessage(
  { suggestedFilename }: DownloadRecord,
  { sure }: DownloadOwner,
  isTask: boolean,
): string {
  const why = sure
    ? `Roo is downloading it because this ${isTask ? 'task runs with' : 'chat has'} Full access.`
    : "Roo can't tell whether you or the agent started this download."
  return `**Be careful:** ${code(shownFilename(suggestedFilename))} may be harmful. ${why} Only open it if you trust where it came from.`
}

/** The same file asked for again in one reply. */
function answerKey(
  { url, suggestedFilename }: DownloadRecord,
  sure: boolean,
): string {
  // A file a page makes itself gets a new address each time.
  const from = /^(blob|data):/.test(url) ? siteOf(url) : url
  return JSON.stringify([sure, from, suggestedFilename])
}

function withFile(
  question: OpenQuestion,
  { filePath, asideFrom, file }: DownloadRecord,
): OpenQuestion {
  return { ...question, path: filePath, asideFrom, file }
}

function cutOffMessage({ name, path }: OpenQuestion): string {
  const about = `Roo was restarted while it was asking you about ${code(shownFilename(name))}, which may be harmful.`
  return path
    ? `${about} The file is still in ${code(dirname(path))} as ${code(basename(path))}. Write something in this chat and Roo asks you again, or delete the file yourself.`
    : `${about} It may be in your download folder. Only open it if you trust where it came from.`
}

/** `promise`, or `waiting` once the budget is spent; rejects on Stop. */
async function within<T>(
  promise: Promise<T>,
  { signal, budgetMs }: WaitOptions,
): Promise<T | 'waiting'> {
  signal?.throwIfAborted()
  let timer: ReturnType<typeof setTimeout> | undefined
  let onAbort: (() => void) | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<'waiting'>((resolve, reject) => {
        if (budgetMs !== undefined) {
          timer = setTimeout(() => resolve('waiting'), Math.max(0, budgetMs))
        }
        onAbort = () => reject(signal?.reason)
        signal?.addEventListener('abort', onAbort, { once: true })
      }),
    ])
  } finally {
    clearTimeout(timer)
    if (onAbort) signal?.removeEventListener('abort', onAbort)
  }
}

/** Where a file comes from, as shown to the user. */
function siteOf(url: string): string | undefined {
  try {
    // A file a page made itself has a blob: address naming the page's site.
    return new URL(url.replace(/^blob:/, '')).host || undefined
  } catch {
    return undefined
  }
}

function note(answer: AskUserResponse): string {
  return 'note' in answer && answer.note ? ` Their note: ${answer.note}` : ''
}

function quote(name: string): string {
  return JSON.stringify(name)
}

/** Markdown code, so nothing in a file name is read as formatting. */
function code(name: string): string {
  return `\`${name.replaceAll('`', "'")}\``
}

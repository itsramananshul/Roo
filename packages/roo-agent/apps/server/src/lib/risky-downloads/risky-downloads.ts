/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { basename, dirname } from 'node:path'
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
import {
  type DownloadOwner,
  DownloadOwners,
  type EndedRun,
  lateDownloads,
} from './download-owners'
import { type OpenQuestion, OpenQuestions } from './open-questions'

/**
 * What happens when an agent downloads a file that may be harmful:
 *
 *   browser reports a download -> mayBeHarmful(name)? -> whose is it?
 *     not proven an agent's     -> nothing, it is the user's own download
 *     agent in Full access      -> keep it, and say so in the chat
 *     agent in Auto or Manual   -> ask (the card ask_user shows)
 *                                    yes -> keep it
 *                                    no, Stop, nobody there -> remove it
 *     outside program, no chat  -> keep it, and say so in the call's result
 *     run that has just ended   -> the same, in a short run of the same chat
 *
 * It hangs on the browser's download events rather than on tools, because a
 * click, a navigation, a script, a playbook step or a page's own timer can
 * all start one, and the real file name is only known by then. The file may
 * already be arriving while the user is asked, so it waits under a name that
 * cannot be opened, and a no deletes it. Tools wait for the answer (report,
 * refusal) before the agent gets a result. A question that a restart cuts off
 * is asked again (askAgain).
 *
 * The browser may hold a file behind a warning of its own. Keeping a file
 * also releases it there (tracker.release): never the user's own, and never
 * after a no.
 */

/** The conversation run a download belongs to. */
export interface DownloadRun {
  conversationId: string
  accessMode: ChatAccessMode
  startedAt: number
  /** False for a scheduled task: a question would never be seen. */
  attended: boolean
  /** False for an incognito chat: nothing about it is written to disk. */
  saved: boolean
  /** Stop: withdraws the question. */
  signal: AbortSignal
  /** Shows the user a message in the chat; false when that is not possible. */
  tell(markdown: string): boolean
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
  /** Its file is surely gone. */
  removed?: boolean
  /** For the agent. */
  message: string
}

/** One risky download by an agent, until its outcome has been reported. */
interface Case {
  /** Undefined: it turned out to be the user's own. */
  owner: Promise<DownloadOwner | undefined>
  verdict: Promise<Verdict | undefined>
}

export class RiskyDownloads {
  readonly owners: DownloadOwners
  private readonly cases = new Map<string, Case>()
  private readonly broker: AskUserBroker
  private readonly questions: OpenQuestions

  constructor(private readonly deps: RiskyDownloadsDeps) {
    const { session, tracker } = deps
    this.broker = deps.broker ?? askUserBroker
    this.questions = deps.questions ?? new OpenQuestions()
    this.owners = new DownloadOwners({
      session,
      tracker,
      liveSince: (ownerId) => {
        const run = deps.runOf(ownerId)
        return run === 'outside' ? 0 : run?.startedAt
      },
    })
    tracker.onStart((record) => {
      if (mayBeHarmful(record.suggestedFilename)) this.open(record)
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
   * Asks the questions of a conversation that a restart cut off, now that a
   * run of it is live. Only about files that surely are the downloaded ones.
   */
  askAgain(conversationId: string, ownerId: string): void {
    for (const question of this.questions.cutOff()) {
      if (question.conversationId !== conversationId) continue
      const run = this.deps.runOf(ownerId)
      if (!run || run === 'outside' || !run.attended) return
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
          { id: ownerId },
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
      // Without its file or its chat there is nothing left to ask.
      if (told && path) await this.questions.set({ ...question, told })
      else await this.questions.delete(guid)
    }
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

  private open(record: DownloadRecord, known?: DownloadOwner): void {
    const owner = known ? Promise.resolve(known) : this.owners.of(record)
    const verdict = owner.then(
      (found) =>
        found &&
        (found.ended
          ? this.decideLate(record, found, found.ended)
          : this.decide(record, found)),
    )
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
    const owner = await this.owners.of(record)
    const run = owner && this.deps.runOf(owner.id)
    if (!run || (run !== 'outside' && run.accessMode !== 'full')) return
    if (await this.deps.tracker.release(record.guid)) this.open(record)
  }

  /** decide(), when the run is over: in a short run of the same chat. */
  private async decideLate(
    record: DownloadRecord,
    owner: DownloadOwner,
    ended: EndedRun,
  ): Promise<Verdict | undefined> {
    // The user may have gone on with the chat, so a run may be live again.
    if (this.deps.runOf(owner.id)) return await this.decide(record, owner)
    let verdict: Verdict | undefined
    await ended.reopen(async () => {
      verdict = await this.decide(record, owner, ended.accessMode)
      if (ended.accessMode === 'full') await Bun.sleep(lateDownloads.noticeMs)
    })
    if (verdict || ended.accessMode === 'full') return verdict
    return await this.remove(record, 'The file was not kept.')
  }

  private async decide(
    record: DownloadRecord,
    owner: DownloadOwner,
    /** Of the run it began in, when that is not the live one. */
    accessMode?: ChatAccessMode,
  ): Promise<Verdict | undefined> {
    const name = shownFilename(record.suggestedFilename)
    const run = this.deps.runOf(owner.id)
    if (run === undefined) return undefined
    if (run === 'outside') {
      await this.keep(record)
      return {
        kept: true,
        message: `${quote(name)} may be harmful. Tell the user so, and that they should only open it if they trust where it came from.`,
      }
    }
    if ((accessMode ?? run.accessMode) === 'full') {
      await this.keep(record)
      const told = run.tell(
        `**Be careful:** ${code(name)} may be harmful. Roo is downloading it because this chat has Full access. Only open it if you trust where it came from.`,
      )
      return {
        kept: true,
        message:
          told && run.attended
            ? `${quote(name)} may be harmful. Roo has told the user so in the chat.`
            : `${quote(name)} may be harmful. Say so in your final answer, and that the user should only open it if they trust where it came from.`,
      }
    }
    if (!run.attended) {
      const verdict = await this.remove(
        record,
        `${quote(name)} was not downloaded: it may be harmful, and nobody is there to say whether they want it. Do not try to get it another way; say so in your final answer.`,
      )
      // After the run there is no agent left to say so.
      if (owner.ended && verdict.removed) {
        run.tell(
          `Roo did not keep ${code(name)}: it may be harmful, and nobody was there to say whether you want it.`,
        )
      }
      return verdict
    }

    const answer = await this.ask(record, name, run)
    const ended = owner.ended ?? this.owners.endedRun(owner.id)
    if (!answer && ended && !run.signal.aborted) {
      // The run ended by itself with the question open: ask again.
      return await this.decideLate(record, owner, ended)
    }
    if (answer?.kind === 'approval' && answer.approved) {
      await this.keep(record)
      return {
        kept: true,
        message: `The user was told that ${quote(name)} may be harmful and still wants it.${note(answer)}`,
      }
    }
    return await this.remove(
      record,
      answer
        ? `${quote(name)} was not downloaded: it may be harmful and the user said no. Do not try to get it another way or ask again; continue without it, or say what you could not do.${note(answer)}`
        : `${quote(name)} was not downloaded: it may be harmful, and the question whether to keep it was closed without an answer. Continue without it.`,
    )
  }

  /**
   * The user's answer about this one download; undefined when the question
   * closed without one. A yes to a file says nothing about the next one, even
   * from the same address.
   */
  private async ask(
    record: DownloadRecord,
    name: string,
    run: DownloadRun,
  ): Promise<AskUserResponse | undefined> {
    const { conversationId, signal } = run
    const { guid, url, suggestedFilename } = record
    if (run.saved) {
      await this.questions.set(
        withFile(
          { guid, conversationId, url, name: suggestedFilename },
          record,
        ),
      )
    }
    await this.deps.tracker.setAside(guid)
    const site = siteOf(url)
    return await this.broker
      .ask(
        {
          conversationId,
          kind: 'approval',
          question: `I think this file may be harmful: ${name}\n${site ? `It comes from ${site}. ` : ''}Do you still want to download it?`,
        },
        signal,
      )
      .answer.catch(() => undefined)
  }

  private async keep(record: DownloadRecord): Promise<void> {
    await this.deps.tracker.putBack(record.guid)
    void this.deps.tracker.release(record.guid)
  }

  private async remove(
    record: DownloadRecord,
    message: string,
  ): Promise<Verdict> {
    const outcome = await this.deps.tracker.discard(record.guid)
    if (outcome === 'removed') return { kept: false, removed: true, message }
    const name = shownFilename(record.suggestedFilename)
    const where = record.filePath
      ? ` There is a file at ${record.filePath}, but Roo is not sure that it is the one that was downloaded.`
      : ''
    const owner = await this.cases.get(record.guid)?.owner
    const run = owner && this.deps.runOf(owner.id)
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

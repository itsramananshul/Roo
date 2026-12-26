/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { realpath, stat } from 'node:fs/promises'
import { dirname, isAbsolute, parse, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { isPathInside } from '@roo/browser-mcp/documents/read-policy'
import type { BrowserOutputFileAccess } from '@roo/browser-mcp/output-file'
import type { FileReceiver } from '@roo/browser-mcp/tools/file-receiver'
import {
  type PageGate,
  type PageGateFilesOptions,
  PageGateRefusal,
  type PageGateWaitOptions,
} from '@roo/browser-mcp/tools/page-gate'
import { sandboxWorkspacePath } from '../../tools/sandbox/workspace'
import {
  type AskUserBroker,
  type AskUserResponse,
  askUserBroker,
  MAX_ASK_QUESTION_CHARS,
} from '../ask-user/ask-user-broker'
import { isAttachedFile } from './attached-files'
import { type GuardedAddress, guardedAddress } from './guarded-address'

/**
 * The question behind browser-mcp's PageGate, for conversations in Auto and
 * Manual mode:
 *
 *   tool opens or reads an address -> PageAccess.admit
 *     not guarded, attached by the user, or in their workspace -> go on
 *     answered earlier in this run                             -> yes or no
 *     else -> approval card (the same one ask_user shows) -> wait
 *
 * The agent's own scripts (the `run` tool) are asked about in the same way,
 * once for all of them. So are files handed to a page, once per file and
 * website: a yes to opening a file is no yes to sending it somewhere, and
 * neither is choosing the folder it is in. Files the user attached and files
 * the agent made in this run go without.
 *
 * An answer holds until the run ends: a task that needs a page several times
 * asks once, and the next message starts afresh. Switching to Full access
 * answers what is open with yes and lifts every no.
 */

type FileAddress = Extract<GuardedAddress, { kind: 'file' }>
type Verdict = { approved: boolean; note?: string }

/** One thing the user can allow, and what the agent hears about it. */
interface Question {
  /** Calls with the same key share one question. */
  key: string
  /** What the answer holds for; just `key` unless it is about several files. */
  covers?: readonly string[]
  text: string
  refused: string
  closed: string
  /** The question is still open; `wait` says how to go on waiting. */
  unanswered: (wait: string) => string
}

/** What one run has asked. A question answered late still lands in its run. */
interface RunAnswers {
  runId: string
  verdicts: Map<string, Verdict>
  /** Open questions by key, so one thing is asked about once. */
  open: Map<string, { id: string; covers: readonly string[] }>
}

export interface PageAccessTurn {
  conversationId: string
  runId: string
  /** When the run began (epoch ms); files made since then are the agent's. */
  runStartedAt: number
  /** The chat's generated and downloaded files, and what was attached to it. */
  outputFiles?: BrowserOutputFileAccess
  /** The folder the user chose for the agent, if any. */
  workspaceDir?: string
  /** Addresses of the tabs the user attached to this message. */
  attachedUrls: readonly string[]
  /** The run's own signal: Stop withdraws the question. */
  signal?: AbortSignal
}

/** One conversation's answers and attached files. */
export class PageAccess {
  private run: RunAnswers = newRun('')
  private fullAccess = false
  /** Files whose tab the user attached; they stay usable in later messages. */
  private readonly attached = new Set<string>()

  constructor(private readonly broker: AskUserBroker = askUserBroker) {}

  /**
   * Follows the conversation's access mode. A call made before a switch to
   * Full access is not held up by its question any longer.
   */
  setFullAccess(fullAccess: boolean): void {
    this.fullAccess = fullAccess
    if (!fullAccess) return
    for (const { id, covers } of [...this.run.open.values()]) {
      this.broker.answer(id, { approved: true })
      // The mode allowed it, not the user: back in Auto it is asked again.
      for (const key of covers) this.run.verdicts.delete(key)
    }
  }

  /** The gate for one tool call. */
  gate(turn: PageAccessTurn): PageGate {
    if (this.run.runId !== turn.runId) this.run = newRun(turn.runId)
    for (const url of turn.attachedUrls) {
      const address = guardedAddress(url)
      if (address?.kind === 'file') this.attached.add(address.key)
    }
    const run = this.run
    return {
      guards: (url, purpose) => guardedAddress(url, purpose) !== null,
      admit: async (url, options = {}) => {
        const address = guardedAddress(url, options.purpose)
        if (!address) return undefined
        if (
          address.kind === 'file' &&
          (this.attached.has(address.key) ||
            (await isInside(turn.workspaceDir, address)) ||
            isPartOfPage(address, options.embeddedIn))
        ) {
          return undefined
        }
        return await this.ask(run, turn, questionAbout(address), options)
      },
      admitFiles: async (files, options) =>
        await this.admitFiles(run, turn, files, options),
      admitCode: async (options = {}) =>
        await this.ask(run, turn, CODE_QUESTION, options),
    }
  }

  private async admitFiles(
    run: RunAnswers,
    turn: PageAccessTurn,
    files: readonly string[],
    options: PageGateFilesOptions,
  ): Promise<string | undefined> {
    if (this.fullAccess) return undefined
    const { receiver } = options
    // A yes is for a website, wherever it shows up. Without one it is for this
    // one document, because the next may belong to somebody else.
    const to = receiver.site ?? { document: receiver.document }
    const undecided = new Map<string, FileToSend>()
    for (const file of files) {
      // Anything else could mean one file here and another in the browser.
      if (
        !isAbsolute(file) ||
        file.includes('\0') ||
        file.length > ROOM_FOR_NAMES
      ) {
        throw new PageGateRefusal(
          `Nothing was uploaded: give the full path of each file, not "${readable(file)}".`,
        )
      }
      // Links are followed, so the question names what is really sent.
      const path = await canonical(file)
      if (await this.isTheirs(turn, file, path, options)) continue
      const key = JSON.stringify(['upload', to, path])
      const folder = await stat(path).then(
        (info) => info.isDirectory(),
        () => false,
      )
      const entry = { key, path, folder }
      const opening = [file, path]
        .map((name) => run.verdicts.get(openingKey(name)))
        .find((verdict) => verdict && !verdict.approved)
      const earlier = opening ?? run.verdicts.get(key)
      if (!earlier) undecided.set(key, entry)
      else if (!earlier.approved) {
        throw saidNo(questionAboutFiles([entry], receiver), earlier.note)
      }
    }
    const notes: string[] = []
    for (const batch of batches([...undecided.values()])) {
      const question = questionAboutFiles(batch, receiver)
      const note = await this.ask(run, turn, question, options)
      if (note) notes.push(note)
    }
    return notes.length > 0 ? notes.join(' ') : undefined
  }

  /** Whether sending the file needs no question: the user or the agent gave it. */
  private async isTheirs(
    turn: PageAccessTurn,
    file: string,
    path: string,
    { downloaded = [] }: PageGateFilesOptions,
  ): Promise<boolean> {
    if (
      this.attached.has(openingKey(file)) ||
      this.attached.has(openingKey(path)) ||
      (await isAttachedFile(turn.outputFiles, path))
    ) {
      return true
    }
    if (await isInside(sandboxWorkspacePath(turn.conversationId), { path })) {
      const info = await stat(path).catch(() => undefined)
      if (info?.isFile() && info.mtimeMs >= turn.runStartedAt) return true
    }
    const made = [
      ...[...(turn.outputFiles?.madeAt ?? [])].map(([at, time]) => ({
        path: at,
        startedAt: time,
      })),
      ...downloaded,
    ].filter(({ startedAt }) => startedAt >= turn.runStartedAt)
    for (const own of made) {
      if ((await canonical(own.path)) === path) return true
    }
    return false
  }

  private async ask(
    run: RunAnswers,
    turn: PageAccessTurn,
    question: Question,
    { signal, budgetMs }: PageGateWaitOptions,
  ): Promise<string | undefined> {
    if (this.fullAccess) return undefined
    const { key, covers = [key] } = question
    const earlier = run.verdicts.get(key)
    if (earlier) {
      if (!earlier.approved) throw saidNo(question, earlier.note)
      return undefined
    }

    let id = run.open.get(key)?.id
    if (id === undefined) {
      id = this.broker.register(
        {
          conversationId: turn.conversationId,
          kind: 'approval',
          question: question.text,
        },
        Date.now(),
        {
          onAnswered: (response) => {
            run.open.delete(key)
            for (const covered of covers) {
              run.verdicts.set(covered, verdictOf(response))
            }
          },
          onWithdrawn: () => run.open.delete(key),
        },
      ).id
      run.open.set(key, { id, covers })
    }

    const stop = anySignal(signal, turn.signal)
    let result: Awaited<ReturnType<AskUserBroker['wait']>>
    try {
      result = await this.broker.wait(id, { signal: stop, budgetMs })
    } catch (error) {
      if (stop?.aborted) throw error
      throw new PageGateRefusal(question.closed)
    }
    if (result.status === 'waiting') {
      throw new PageGateRefusal(
        question.unanswered(
          `Call ask_user_wait with id "${id}" now to keep waiting, and repeat this call only if they approve.`,
        ),
      )
    }
    const verdict = verdictOf(result.response)
    if (!verdict.approved) throw saidNo(question, verdict.note)
    return verdict.note
  }
}

function newRun(runId: string): RunAnswers {
  return { runId, verdicts: new Map(), open: new Map() }
}

function verdictOf(response: AskUserResponse): Verdict {
  return response.kind === 'approval'
    ? { approved: response.approved, note: response.note }
    : { approved: false }
}

/** How long a yes lasts, in every question the same words. */
const UNTIL = 'until this reply is finished'

const QUESTIONS: Record<GuardedAddress['kind'], string> = {
  file: `May the agent open this file or folder on your computer? It can then read it ${UNTIL}.`,
  'own-page': `May the agent open Roo's own pages? It can then see and change your Roo settings ${UNTIL}.`,
  'browser-page': `May the agent change something on this browser page? It can then change your browser's settings and extensions ${UNTIL}.`,
}

function questionAbout(address: GuardedAddress): Question {
  const { key, kind, shown } = address
  const [doing, done] =
    kind === 'browser-page' ? ['change', 'changed'] : ['open', 'opened']
  return {
    key,
    text: `${QUESTIONS[kind]}\n${readable(shown)}`,
    refused: `The user said no to ${kind === 'browser-page' ? 'changing' : 'opening'} ${shown}, so it was not ${done}. Do not try to reach it another way or ask again; continue without it, or say what you could not do.`,
    closed: `The question whether you may ${doing} ${shown} was closed without an answer, so it was not ${done}. Continue without it.`,
    unanswered: (wait) =>
      `${shown} was not ${done}: Roo is asking the user whether you may ${doing} it, and they have not answered yet. ${wait}`,
  }
}

interface FileToSend {
  key: string
  path: string
  folder: boolean
}

function questionAboutFiles(
  files: readonly FileToSend[],
  receiver: FileReceiver,
): Question {
  const one = files.length === 1
  const folders = files.some((file) => file.folder)
  const what = one
    ? folders
      ? 'this folder and everything in it'
      : 'this file'
    : `these ${files.length} ${folders ? 'files and folders' : 'files'}`
  const where = shownReceiver(receiver)
  const them = one ? 'it' : 'them'
  const then = isUnknown(receiver)
    ? `Roo can't tell which website that page belongs to. The agent can then`
    : 'It can then'
  const names = files.map((file) => readable(file.path))
  const list = names.join(', ')
  const covers = files.map((file) => file.key)
  return {
    key: covers.join('\n'),
    covers,
    text: `May the agent upload ${what} from your computer to ${where}? ${then} send ${them} there ${UNTIL}.\n${names.join('\n')}`,
    refused: `The user said no to uploading ${list}, so nothing was uploaded. Do not send ${them} another way or ask again; continue without ${them}, or say what you could not do.`,
    closed: `The question whether you may upload ${list} was closed without an answer, so nothing was uploaded. Continue without ${them}.`,
    unanswered: (wait) =>
      `Nothing was uploaded: Roo is asking the user whether you may upload ${list} to ${where}, and they have not answered yet. ${wait}`,
  }
}

/** Where files go, in words: the site that gets them, and where it is shown. */
function shownReceiver(receiver: FileReceiver): string {
  const { site, inside } = receiver
  if (inside === undefined) return site ?? 'the open page'
  const around = inside ?? 'another page'
  return site ? `${site}, inside ${around}` : `a page embedded in ${around}`
}

/** A sandboxed frame without an address does not say who is behind it. */
function isUnknown({ site, inside }: FileReceiver): boolean {
  return site === undefined && inside !== undefined
}

/** What a question has left for file names besides its own words. */
const ROOM_FOR_NAMES = MAX_ASK_QUESTION_CHARS - 400

/** The card cuts long questions off, and nobody can allow what it hides. */
function batches(files: readonly FileToSend[]): FileToSend[][] {
  const result: FileToSend[][] = []
  let used = ROOM_FOR_NAMES
  for (const file of files) {
    used += file.path.length + 1
    if (used > ROOM_FOR_NAMES) {
      result.push([])
      used = file.path.length + 1
    }
    result.at(-1)?.push(file)
  }
  return result
}

/** A name on one line, without signs that hide or turn round parts of it. */
function readable(name: string): string {
  return name.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, '\uFFFD')
}

/** What a question about opening `path` was answered under. */
function openingKey(path: string): string {
  return guardedAddress(pathToFileURL(path).href)?.key ?? path
}

/** A script in Roo's server cannot be kept from anything, so it says so. */
const CODE_QUESTION: Question = {
  key: 'code',
  text: `May the agent run its own scripts on your computer? They can read and change your files, start programs and use the keys saved in Roo ${UNTIL}.`,
  refused:
    'The user said no to running scripts, so nothing was run. Do not try to run code another way or ask again; use the other browser tools (snapshot, act, extract, tabs_read), or say what you could not do.',
  closed:
    'The question whether you may run scripts was closed without an answer, so nothing was run. Continue with the other browser tools.',
  unanswered: (wait) =>
    `Nothing was run: Roo is asking the user whether you may run scripts, and they have not answered yet. ${wait}`,
}

function saidNo(question: Question, note?: string): PageGateRefusal {
  return new PageGateRefusal(
    `${question.refused}${note ? ` Their note: ${note}` : ''}`,
  )
}

function anySignal(
  ...signals: (AbortSignal | undefined)[]
): AbortSignal | undefined {
  const present = signals.filter((signal) => signal !== undefined)
  return present.length > 1 ? AbortSignal.any(present) : present[0]
}

/** Follows links, so a link in the folder does not lead out of it. */
async function isInside(
  folder: string | undefined,
  { path }: { path?: string },
): Promise<boolean> {
  if (!folder || !path) return false
  return isPathInside(await canonical(folder), await canonical(path))
}

async function canonical(path: string): Promise<string> {
  return await realpath(path).catch(() => resolve(path))
}

/**
 * A page saved with "Save page as" keeps its frames in `<name>_files` next to
 * it; those belong to the page. Any other file in a frame is its own file.
 */
function isPartOfPage(
  { path }: FileAddress,
  embeddedIn: string | undefined,
): boolean {
  const page = embeddedIn ? guardedAddress(embeddedIn) : null
  if (!path || page?.kind !== 'file' || !page.path) return false
  const { dir, name } = parse(page.path)
  return dirname(path) === resolve(dir, `${name}_files`)
}

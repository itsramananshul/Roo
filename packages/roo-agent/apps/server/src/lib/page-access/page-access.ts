/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { realpath } from 'node:fs/promises'
import { dirname, parse, resolve } from 'node:path'
import { isPathInside } from '@roo/browser-mcp/documents/read-policy'
import {
  type PageGate,
  PageGateRefusal,
  type PageGateWaitOptions,
} from '@roo/browser-mcp/tools/page-gate'
import {
  type AskUserBroker,
  type AskUserResponse,
  askUserBroker,
} from '../ask-user/ask-user-broker'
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
 * once for all of them.
 *
 * An answer holds until the run ends: a task that needs a page several times
 * asks once, and the next message starts afresh. Switching to Full access
 * answers what is open with yes and lifts every no.
 */

type FileAddress = Extract<GuardedAddress, { kind: 'file' }>
type Verdict = { approved: boolean; note?: string }

/** One thing the user can allow, and what the agent hears about it. */
interface Question {
  /** Calls with the same key share one question and its answer. */
  key: string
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
  /** Open question ids by key, so one thing is asked about once. */
  open: Map<string, string>
}

export interface PageAccessTurn {
  conversationId: string
  runId: string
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
    for (const [key, id] of [...this.run.open]) {
      this.broker.answer(id, { approved: true })
      // The mode allowed it, not the user: back in Auto it is asked again.
      this.run.verdicts.delete(key)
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
      admitCode: async (options = {}) =>
        await this.ask(run, turn, CODE_QUESTION, options),
    }
  }

  private async ask(
    run: RunAnswers,
    turn: PageAccessTurn,
    question: Question,
    { signal, budgetMs }: PageGateWaitOptions,
  ): Promise<string | undefined> {
    if (this.fullAccess) return undefined
    const { key } = question
    const earlier = run.verdicts.get(key)
    if (earlier) {
      if (!earlier.approved) throw saidNo(question, earlier.note)
      return undefined
    }

    let id = run.open.get(key)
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
            run.verdicts.set(key, verdictOf(response))
          },
          onWithdrawn: () => run.open.delete(key),
        },
      ).id
      run.open.set(key, id)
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

const QUESTIONS: Record<GuardedAddress['kind'], string> = {
  file: 'May the agent open this file or folder on your computer?',
  'own-page':
    "May the agent open Roo's own pages? It can then see and change your Roo settings until this task ends.",
  'browser-page':
    "May the agent change something on this browser page? It can then change your browser's settings and extensions until this task ends.",
}

function questionAbout(address: GuardedAddress): Question {
  const { key, kind, shown } = address
  const [doing, done] =
    kind === 'browser-page' ? ['change', 'changed'] : ['open', 'opened']
  return {
    key,
    text: `${QUESTIONS[kind]}\n${shown}`,
    refused: `The user said no to ${kind === 'browser-page' ? 'changing' : 'opening'} ${shown}, so it was not ${done}. Do not try to reach it another way or ask again; continue without it, or say what you could not do.`,
    closed: `The question whether you may ${doing} ${shown} was closed without an answer, so it was not ${done}. Continue without it.`,
    unanswered: (wait) =>
      `${shown} was not ${done}: Roo is asking the user whether you may ${doing} it, and they have not answered yet. ${wait}`,
  }
}

/** A script in Roo's server cannot be kept from anything, so it says so. */
const CODE_QUESTION: Question = {
  key: 'code',
  text: 'May the agent run its own scripts on your computer? They can read and change your files, start programs and use the keys saved in Roo until this task ends.',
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
  { path }: FileAddress,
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

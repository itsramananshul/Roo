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
  type PageGateAdmitOptions,
  PageGateRefusal,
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
 * An answer holds until the run ends: a task that needs a page several times
 * asks once, and the next message starts afresh.
 */

type FileAddress = Extract<GuardedAddress, { kind: 'file' }>
type Verdict = { approved: boolean; note?: string }

/** What one run has asked. A question answered late still lands in its run. */
interface RunAnswers {
  runId: string
  verdicts: Map<string, Verdict>
  /** Open question ids by address key, so one address is asked about once. */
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
  /** Files whose tab the user attached; they stay usable in later messages. */
  private readonly attached = new Set<string>()

  constructor(private readonly broker: AskUserBroker = askUserBroker) {}

  /** The gate for one tool call. */
  gate(turn: PageAccessTurn): PageGate {
    if (this.run.runId !== turn.runId) this.run = newRun(turn.runId)
    for (const url of turn.attachedUrls) {
      const address = guardedAddress(url)
      if (address?.kind === 'file') this.attached.add(address.key)
    }
    const run = this.run
    return {
      guards: (url) => guardedAddress(url) !== null,
      admit: async (url, options = {}) => {
        const address = guardedAddress(url)
        if (!address) return undefined
        if (
          address.kind === 'file' &&
          (this.attached.has(address.key) ||
            (await isInside(turn.workspaceDir, address)) ||
            isPartOfPage(address, options.embeddedIn))
        ) {
          return undefined
        }
        return await this.ask(run, turn, address, options)
      },
    }
  }

  private async ask(
    run: RunAnswers,
    turn: PageAccessTurn,
    address: GuardedAddress,
    { signal, budgetMs }: PageGateAdmitOptions,
  ): Promise<string | undefined> {
    const { key } = address
    const earlier = run.verdicts.get(key)
    if (earlier) {
      if (!earlier.approved) throw saidNo(address, earlier.note)
      return undefined
    }

    let id = run.open.get(key)
    if (id === undefined) {
      id = this.broker.register(
        {
          conversationId: turn.conversationId,
          kind: 'approval',
          question: questionFor(address),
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
      throw new PageGateRefusal(
        `The question whether you may open ${address.shown} was closed without an answer, so it was not opened. Continue without it.`,
      )
    }
    if (result.status === 'waiting') {
      throw new PageGateRefusal(
        `${address.shown} was not opened: Roo is asking the user whether you may open it, and they have not answered yet. Call ask_user_wait with id "${id}" now to keep waiting, and repeat this call only if they approve.`,
      )
    }
    const verdict = verdictOf(result.response)
    if (!verdict.approved) throw saidNo(address, verdict.note)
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

function questionFor(address: GuardedAddress): string {
  return address.kind === 'file'
    ? `May the agent open this file or folder on your computer?\n${address.shown}`
    : `May the agent open Roo's own pages? It can then see and change your Roo settings until this task ends.\n${address.shown}`
}

function saidNo(address: GuardedAddress, note?: string): PageGateRefusal {
  return new PageGateRefusal(
    `The user said no to opening ${address.shown}, so it was not opened. Do not try to reach it another way or ask again; continue without it, or say what you could not do.${note ? ` Their note: ${note}` : ''}`,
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

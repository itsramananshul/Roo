/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Answers the permission requests of CLI agents (ACP
 * session/request_permission) by the chat's access mode:
 *
 *   Full access  -> yes, without a question
 *   Auto, Manual -> only reads, or one of Roo's own tools -> yes
 *                   answered earlier in this run          -> the same answer
 *                   nobody there to answer                -> no, at once
 *                   else -> approval card (the one ask_user shows) -> wait
 *
 * The mode is read when the request comes in, not when the turn began, so a
 * change by the user counts from the agent's next step. A yes is passed on as
 * "allow once"; Roo remembers it itself until the run ends, so the agent never
 * hears "always" from a user who did not say so.
 *
 * Questions can hold keys and private text: nothing of a request is logged.
 */

import type {
  AcpPermissionDecision,
  AcpPermissionRequest,
  AcpxToolCall,
} from '@roo/acpx-ai-provider'
import type { ChatAccessMode } from '@roo/shared/schemas/agent'
import {
  type AskUserBroker,
  askUserBroker,
} from '../../ask-user/ask-user-broker'
import { logger } from '../../logger'
import {
  isUnexplained,
  type PermissionQuestion,
  permissionQuestion,
} from './permission-question'

/** Who answers during a turn, as the chat service passes it. */
export interface AgentPermissionTurn {
  /** Answers hold for one run, which may span several turns. */
  runId: string
  /** The chat's mode right now. */
  accessMode: () => ChatAccessMode
  /** Nobody is there to answer (a scheduled task). */
  unattended?: boolean
  /** The note the user typed with an answer; the protocol has no place for it. */
  onNote?: (note: string) => void
}

export interface AgentPermissionScope extends AgentPermissionTurn {
  conversationId: string
  /** The turn's own signal: Stop withdraws its questions. */
  signal?: AbortSignal
  /** Tells the user, in the reply, why something was refused unasked. */
  tell?: (message: string) => void
}

export const NOBODY_THERE_MESSAGE =
  'Roo refused something this agent wanted to do, because nobody is here to allow it. Give the task Full access to let it act on its own.'

/** How long a request waits for the report of the call it only names. */
const REPORT_WAIT_MS = 1_000
const REPORT_POLL_MS = 10

const YES: AcpPermissionDecision = { outcome: 'allow_once' }
const NO: AcpPermissionDecision = { outcome: 'reject_once' }

interface RunAnswers {
  runId: string
  verdicts: Map<string, boolean>
  open: Map<string, OpenQuestion>
}

interface OpenQuestion {
  answer: Promise<boolean>
  /** Requests waiting for it; the last one to give up closes the card. */
  waiting: number
  close: AbortController
}

interface LiveTurn {
  scope: AgentPermissionScope
  ended: AbortController
  told: boolean
}

export class AgentPermissions {
  /** The latest turn of each session. It stays, ended, until the next one. */
  private readonly turns = new Map<string, LiveTurn>()
  private readonly runs = new Map<string, RunAnswers>()

  constructor(private readonly broker: AskUserBroker = askUserBroker) {}

  /** Starts a turn; the returned function ends it and closes its questions. */
  begin(sessionKey: string, scope: AgentPermissionScope): () => void {
    const turn: LiveTurn = { scope, ended: new AbortController(), told: false }
    this.turns.set(sessionKey, turn)
    if (this.runs.get(sessionKey)?.runId !== scope.runId) {
      this.runs.set(sessionKey, {
        runId: scope.runId,
        verdicts: new Map(),
        open: new Map(),
      })
    }
    return () => turn.ended.abort()
  }

  forget(sessionKey: string): void {
    this.turns.get(sessionKey)?.ended.abort()
    this.turns.delete(sessionKey)
    this.runs.delete(sessionKey)
  }

  /** The agent is held up by a question the user has not answered. */
  isWaiting(sessionKey: string): boolean {
    return (this.runs.get(sessionKey)?.open.size ?? 0) > 0
  }

  /**
   * The answer to one request. Never throws: acpx would fall back to its own
   * rule and put the error, which may quote the request, in its log.
   */
  async decide(
    sessionKey: string,
    { raw }: AcpPermissionRequest,
    options: {
      signal: AbortSignal
      reported: (toolCallId: string) => AcpxToolCall | undefined
      /** The mode the process was started in, for a request before any turn. */
      startedInFullAccess: boolean
    },
  ): Promise<AcpPermissionDecision | undefined> {
    const { signal, reported, startedInFullAccess } = options
    const inFullAccess = () =>
      this.turns.get(sessionKey)
        ? this.turns.get(sessionKey)?.scope.accessMode() === 'full'
        : startedInFullAccess
    // Undefined leaves it to acpx, which was told to approve everything.
    const granted = startedInFullAccess ? undefined : YES
    if (inFullAccess()) return granted
    try {
      const known = await this.reportOf(raw, reported, signal)
      if (inFullAccess()) return granted
      const question = permissionQuestion(raw, known)
      if (!question) return YES
      const turn = this.turns.get(sessionKey)
      const run = this.runs.get(sessionKey)
      if (!turn || !run || turn.ended.signal.aborted) {
        return this.refuse('no turn is running')
      }
      if (turn.scope.signal?.aborted || signal.aborted) {
        return { outcome: 'cancel' }
      }
      const earlier = earlierVerdict(run, question)
      if (earlier !== undefined) return earlier ? YES : NO
      if (turn.scope.unattended) {
        if (!turn.told) turn.scope.tell?.(NOBODY_THERE_MESSAGE)
        turn.told = true
        return this.refuse('nobody is there to answer')
      }
      return (await this.ask(run, turn, question, signal)) ? YES : NO
    } catch {
      // Stop, or the run ended: the question was withdrawn unanswered.
      return { outcome: 'cancel' }
    }
  }

  /**
   * What the agent reported about the call. Codex names a file change or tool
   * only there, and the report may still be on its way.
   */
  private async reportOf(
    raw: AcpPermissionRequest['raw'],
    reported: (toolCallId: string) => AcpxToolCall | undefined,
    signal: AbortSignal,
  ): Promise<AcpxToolCall | undefined> {
    const { toolCallId } = raw.toolCall
    const deadline = Date.now() + (isUnexplained(raw) ? REPORT_WAIT_MS : 0)
    let known = reported(toolCallId)
    while (!known && Date.now() < deadline && !signal.aborted) {
      await Bun.sleep(REPORT_POLL_MS)
      known = reported(toolCallId)
    }
    return known
  }

  private refuse(reason: string): AcpPermissionDecision {
    logger.info('Refused a permission request of a CLI agent', { reason })
    return NO
  }

  /** Asks, or joins the same question if it is already on the screen. */
  private async ask(
    run: RunAnswers,
    turn: LiveTurn,
    question: PermissionQuestion,
    signal: AbortSignal,
  ): Promise<boolean> {
    const id =
      question.covers.length > 0
        ? question.covers.join('\n')
        : crypto.randomUUID()
    const open = run.open.get(id) ?? this.open(run, turn, id, question)
    open.waiting += 1
    const giveUp = () => {
      open.waiting -= 1
      if (open.waiting === 0) open.close.abort()
    }
    signal.addEventListener('abort', giveUp, { once: true })
    try {
      return await open.answer
    } finally {
      signal.removeEventListener('abort', giveUp)
    }
  }

  private open(
    run: RunAnswers,
    { scope, ended }: LiveTurn,
    id: string,
    question: PermissionQuestion,
  ): OpenQuestion {
    const close = new AbortController()
    const { answer } = this.broker.ask(
      {
        conversationId: scope.conversationId,
        kind: 'approval',
        question: question.text,
      },
      AbortSignal.any([
        close.signal,
        ended.signal,
        ...(scope.signal ? [scope.signal] : []),
      ]),
    )
    const settled = answer
      .then((response) => {
        const approved = response.kind === 'approval' && response.approved
        // Switching to Full access answers what is open. That was the mode,
        // not the user: back in Auto or Manual it is asked again.
        if (scope.accessMode() === 'full') return approved
        for (const covered of question.covers) {
          run.verdicts.set(covered, approved)
        }
        if (response.kind === 'approval' && response.note) {
          scope.onNote?.(response.note)
        }
        return approved
      })
      .finally(() => run.open.delete(id))
    const open = { answer: settled, waiting: 0, close }
    run.open.set(id, open)
    return open
  }
}

function earlierVerdict(
  { verdicts }: RunAnswers,
  { covers }: PermissionQuestion,
): boolean | undefined {
  if (covers.some((covered) => verdicts.get(covered) === false)) return false
  return covers.length > 0 && covers.every((covered) => verdicts.get(covered))
    ? true
    : undefined
}

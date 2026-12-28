/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

/**
 * Pending questions from agents to the human, and their answers.
 *
 *   agent -> ask_user tool -> broker.ask()      (registers, then waits)
 *   side panel / phone / notification -> GET /ask-user/pending, /events
 *   user -> POST /ask-user/:id/answer -> broker.answer() -> tool resolves
 *   Stop -> the run's abort signal -> broker drops the request -> tool rejects
 *
 * The broker is in-memory on purpose: a pending question belongs to a live
 * tool call, and a server restart ends that call anyway. There is no timeout
 * (owner policy: agent work is never cut off by a clock); only an answer or
 * the run's abort signal ends the wait. A scheduled run is stopped when nobody
 * answers for a day (unanswered-runs.ts).
 *
 * Some MCP clients abandon a tool call after a fixed time Roo cannot raise
 * (Codex: 300 s). For them a wait carries a budget: when it runs out the
 * question stays open, the tool returns "still waiting", and the agent picks
 * the same question up again with `ask_user_wait`. An answer given between
 * those calls is held until the next one collects it.
 *
 * A question must not outlive the run that asked it, or its card would sit
 * on every surface with nobody left to read the answer. ConversationRuns
 * calls `withdrawConversation` whenever a run ends (completed, stopped,
 * failed, or its client went away), which closes every open question of
 * that conversation and rejects any wait still pending on one. A client outside
 * Roo has no run: its question ends once nobody has waited for it for a while.
 */

export const ASK_USER_KINDS = ['question', 'approval', 'takeover'] as const
export type AskUserKind = (typeof ASK_USER_KINDS)[number]

/** The longest question an agent may write itself. */
export const MAX_ASK_QUESTION_CHARS = 2_000
/**
 * The longest text a card shows. Roo's own approvals quote what is about to
 * happen, such as a whole command. What does not fit cannot be approved:
 * nobody can allow what is hidden.
 */
export const MAX_SHOWN_QUESTION_CHARS = 100_000
export const MAX_ASK_CHOICES = 8
export const MAX_ASK_CHOICE_CHARS = 200
export const MAX_ASK_ANSWER_CHARS = 4_000
export const MAX_ASK_CLOSE_TABS = 500

export interface AskUserPage {
  pageId: number
  tabId?: number
  url?: string
  title?: string
}

export interface AskUserRequest {
  id: string
  /** Undefined for MCP clients without a conversation lease. */
  conversationId?: string
  kind: AskUserKind
  question: string
  /** The question is cut off, so it can be denied but not approved. */
  incomplete?: true
  choices: string[]
  page?: AskUserPage
  /**
   * For an approval to close the user's own tabs: the tabs, listed on the
   * card. Approving lets the asking agent close exactly these.
   */
  closeTabs?: AskUserPage[]
  createdAt: number
}

export type AskUserResponse =
  | { kind: 'question'; answer: string; choice?: string }
  | { kind: 'question'; declined: true }
  | { kind: 'approval'; approved: boolean; note?: string }
  | { kind: 'takeover'; done: true; note?: string }
  | { kind: 'takeover'; declined: true; note?: string }
  /** Nobody pressed anything: the user closed the tab. */
  | { kind: 'takeover'; closed: true }

/** What a client posts; validated against the request's kind. */
export interface AskUserAnswerInput {
  text?: string
  choice?: string
  approved?: boolean
  done?: boolean
  declined?: boolean
}

export interface AskUserInput {
  conversationId?: string
  kind: AskUserKind
  question: string
  choices?: string[]
  page?: AskUserPage
  closeTabs?: AskUserPage[]
}

export type AnswerResult =
  | { ok: true }
  | { ok: false; reason: 'not-found' }
  | { ok: false; reason: 'invalid'; message: string }

export class AskUserAbortedError extends Error {
  constructor() {
    super('The run was stopped before the user answered')
    this.name = 'AbortError'
  }
}

interface Waiter {
  answer(response: AskUserResponse): void
  /** The question was withdrawn while this call waited. */
  withdraw(): void
}

interface PendingEntry {
  request: AskUserRequest
  /** The calls currently waiting on this question. */
  waiters: Set<Waiter>
  /** Waits that ran out of budget and are expected back with another call. */
  returning: number
  /**
   * The user wrote in the chat instead of pressing a button on this takeover.
   * The page stays theirs and the card open; the agent reads the message in a
   * new turn and says with its next wait what it meant.
   */
  held?: boolean
  /** Ends the question of a client outside Roo that does not come back. */
  goneTimer?: ReturnType<typeof setTimeout>
  /**
   * An answer that arrived while no call was waiting (a client with a
   * per-call limit is between `ask_user_wait` calls). Kept until collected.
   */
  response?: AskUserResponse
  /** Runs once if the question closes without its answer being collected. */
  onWithdrawn?: () => void
  onAnswered?: (response: AskUserResponse) => void
}

export interface AskUserRegisterOptions {
  /**
   * Called once when the question is withdrawn (Stop, the run ended, the
   * conversation was cleared) instead of answered and collected. A tool that
   * set something up for the question (a takeover's "user is solving" lock)
   * releases it here: no call may be waiting when the run ends, so the
   * tool's own error path would never run.
   */
  onWithdrawn?: () => void
  /**
   * Called as soon as the user answers, whichever call collects the answer.
   * The page gate records its yes or no here, because the answer may go to
   * an ask_user_wait call instead of the one that asked.
   */
  onAnswered?: (response: AskUserResponse) => void
}

/** How a bounded wait ended: the answer, or the budget ran out first. */
export type AskUserWaitResult =
  | { status: 'answered'; response: AskUserResponse }
  | { status: 'waiting' }

export interface AskUserWaitOptions {
  /**
   * Stop: rejects the wait, and withdraws the question unless another call
   * still wants its answer.
   */
  signal?: AbortSignal
  /**
   * Resolve `{ status: 'waiting' }` after this long, leaving the question
   * open for a later `wait`. Undefined waits for the answer.
   */
  budgetMs?: number
}

/**
 * How long a question of a client outside Roo stays without a call waiting on
 * it. Such a client is told to wait again at once and never says goodbye; its
 * sign-in would keep the page locked for every chat.
 */
const CLIENT_GONE_MS = 5 * 60_000

/** Largest delay a JavaScript timer accepts. */
const MAX_TIMER_DELAY_MS = 2_147_483_647

type Listener = (pending: AskUserRequest[]) => void

/**
 * Checks a posted answer against the question it answers. Pure, so the card
 * rules (a choice must be one offered, approval needs a verdict) are tested
 * without HTTP.
 */
export function validateAnswer(
  request: Pick<AskUserRequest, 'kind' | 'choices' | 'incomplete'>,
  input: AskUserAnswerInput,
): AskUserResponse | { error: string } {
  const text = input.text?.trim().slice(0, MAX_ASK_ANSWER_CHARS) || undefined
  switch (request.kind) {
    case 'question': {
      if (input.declined) return { kind: 'question', declined: true }
      if (input.choice !== undefined) {
        if (!request.choices.includes(input.choice)) {
          return { error: 'That choice was not offered' }
        }
        return {
          kind: 'question',
          answer: text ?? input.choice,
          choice: input.choice,
        }
      }
      if (!text) return { error: 'Type an answer or pick a choice' }
      return { kind: 'question', answer: text }
    }
    case 'approval': {
      if (typeof input.approved !== 'boolean') {
        return { error: 'Approve or deny' }
      }
      if (input.approved && request.incomplete) {
        return { error: 'This is too long to show, so it cannot be approved' }
      }
      return {
        kind: 'approval',
        approved: input.approved,
        ...(text && { note: text }),
      }
    }
    case 'takeover': {
      if (input.declined) {
        return { kind: 'takeover', declined: true, ...(text && { note: text }) }
      }
      if (input.done !== true) return { error: 'Press Done when finished' }
      return { kind: 'takeover', done: true, ...(text && { note: text }) }
    }
  }
}

function buildRequest(input: AskUserInput, now: number): AskUserRequest {
  const question = input.question.trim()
  const hidden = question.length - MAX_SHOWN_QUESTION_CHARS
  return {
    id: crypto.randomUUID(),
    ...(input.conversationId && { conversationId: input.conversationId }),
    kind: input.kind,
    question:
      hidden > 0
        ? `${question.slice(0, MAX_SHOWN_QUESTION_CHARS)}\n[… ${hidden} more characters. This is too long to show.]`
        : question,
    ...(hidden > 0 && { incomplete: true as const }),
    choices: input.kind === 'question' ? normalizeChoices(input.choices) : [],
    ...(input.page && { page: input.page }),
    ...(input.kind === 'approval' &&
      input.closeTabs?.length && {
        closeTabs: input.closeTabs.slice(0, MAX_ASK_CLOSE_TABS),
      }),
    createdAt: now,
  }
}

export function normalizeChoices(choices: readonly string[] | undefined) {
  const out: string[] = []
  for (const choice of choices ?? []) {
    const trimmed = choice.trim().slice(0, MAX_ASK_CHOICE_CHARS)
    if (trimmed && !out.includes(trimmed)) out.push(trimmed)
    if (out.length >= MAX_ASK_CHOICES) break
  }
  return out
}

export class AskUserBroker {
  private readonly pending = new Map<string, PendingEntry>()
  private readonly listeners = new Set<Listener>()
  private readonly withdrawnListeners = new Set<
    (conversationId: string) => void
  >()

  constructor(private readonly clientGoneMs = CLIENT_GONE_MS) {}

  /**
   * Registers a question and waits for its answer. Rejects with an AbortError
   * when `signal` aborts (the user pressed Stop, or the MCP request was
   * cancelled); the question disappears from every surface either way.
   */
  ask(
    input: AskUserInput,
    signal?: AbortSignal,
    now: number = Date.now(),
  ): { request: AskUserRequest; answer: Promise<AskUserResponse> } {
    if (signal?.aborted) {
      return {
        request: buildRequest(input, now),
        answer: Promise.reject(new AskUserAbortedError()),
      }
    }
    const request = this.register(input, now)
    const answer = this.wait(request.id, { signal }).then((result) => {
      // Unbounded, so only an answer (or Stop, which rejects) ends it.
      if (result.status !== 'answered') throw new AskUserAbortedError()
      return result.response
    })
    return { request, answer }
  }

  /** Shows a question on every surface without waiting for it. */
  register(
    input: AskUserInput,
    now: number = Date.now(),
    options: AskUserRegisterOptions = {},
  ): AskUserRequest {
    const request = buildRequest(input, now)
    this.pending.set(request.id, {
      request,
      waiters: new Set(),
      returning: 0,
      onWithdrawn: options.onWithdrawn,
      onAnswered: options.onAnswered,
    })
    this.emit()
    return request
  }

  /** The question with this id, open or answered but not yet collected. */
  get(id: string): AskUserRequest | undefined {
    return this.pending.get(id)?.request
  }

  /**
   * Waits for the answer to a registered question. With a budget the wait
   * may end first with `{ status: 'waiting' }`; the question stays open (and
   * an answer given meanwhile is kept) for the next `wait`. A collected
   * answer forgets the question. Rejects with an AbortError when `signal`
   * aborts, or when the id is unknown. An aborted wait withdraws the question
   * only if no other call wants the answer: several calls can wait on one
   * question, and cancelling one of them is not an answer for the rest.
   */
  wait(
    id: string,
    options: AskUserWaitOptions = {},
  ): Promise<AskUserWaitResult> {
    const entry = this.pending.get(id)
    if (!entry) return Promise.reject(new AskUserAbortedError())
    clearTimeout(entry.goneTimer)
    entry.held = false
    if (entry.response) {
      this.pending.delete(id)
      return Promise.resolve({ status: 'answered', response: entry.response })
    }
    const { signal, budgetMs } = options
    if (entry.returning > 0) entry.returning -= 1
    if (signal?.aborted) {
      this.withdrawUnlessWanted(id, entry)
      return Promise.reject(new AskUserAbortedError())
    }
    return new Promise<AskUserWaitResult>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined
      const cleanup = () => {
        entry.waiters.delete(waiter)
        signal?.removeEventListener('abort', onAbort)
        if (timer !== undefined) clearTimeout(timer)
      }
      const waiter: Waiter = {
        answer: (response) => {
          cleanup()
          resolve({ status: 'answered', response })
        },
        withdraw: () => {
          cleanup()
          reject(new AskUserAbortedError())
        },
      }
      const onAbort = () => {
        cleanup()
        this.withdrawUnlessWanted(id, entry)
        reject(new AskUserAbortedError())
      }
      entry.waiters.add(waiter)
      signal?.addEventListener('abort', onAbort, { once: true })
      if (budgetMs !== undefined) {
        timer = setTimeout(
          () => {
            cleanup()
            entry.returning += 1
            this.endUnlessBack(id, entry)
            resolve({ status: 'waiting' })
          },
          Math.min(Math.max(budgetMs, 0), MAX_TIMER_DELAY_MS),
        )
      }
    })
  }

  /** `unread`: a yes that does not come from reading this question. */
  answer(
    id: string,
    input: AskUserAnswerInput,
    { unread = false }: { unread?: boolean } = {},
  ): AnswerResult {
    const entry = this.pending.get(id)
    if (!entry || entry.response) return { ok: false, reason: 'not-found' }
    const response = validateAnswer(
      unread ? { ...entry.request, incomplete: undefined } : entry.request,
      input,
    )
    if ('error' in response) {
      return { ok: false, reason: 'invalid', message: response.error }
    }
    this.deliver(id, entry, response)
    return { ok: true }
  }

  /** The page of an open question is the same tab under a new id. */
  movePage(id: string, page: AskUserPage): void {
    const entry = this.pending.get(id)
    if (!entry) return
    entry.request.page = page
    if (!entry.response) this.emit()
  }

  /** Ends a takeover whose tab the user closed: nobody can press Done there. */
  tabClosed(id: string): void {
    const entry = this.pending.get(id)
    if (!entry || entry.response || entry.request.kind !== 'takeover') return
    this.deliver(id, entry, { kind: 'takeover', closed: true })
  }

  /**
   * True while the agent waits for something the user can also write in the
   * chat: a question or a takeover. An approval keeps needing its button.
   */
  acceptsMessage(conversationId: string): boolean {
    const open = this.openIn(conversationId)
    return (
      open.some((entry) => !entry.held) &&
      open.every((entry) => entry.request.kind !== 'approval')
    )
  }

  /** The conversation's takeover of this page that has no answer yet. */
  openTakeover(
    conversationId: string | undefined,
    pageId: number,
  ): AskUserRequest | undefined {
    if (conversationId === undefined) return undefined
    return this.openIn(conversationId).find(
      ({ request }) =>
        request.kind === 'takeover' && request.page?.pageId === pageId,
    )?.request
  }

  /** Before an interrupt for a message of the user: see PendingEntry.held. */
  holdTakeovers(conversationId: string, held: boolean): void {
    for (const entry of this.openIn(conversationId)) {
      if (entry.request.kind === 'takeover') entry.held = held
    }
  }

  /** The takeovers the user's latest message may be about. */
  heldTakeovers(conversationId: string): AskUserRequest[] {
    return [...this.pending.values()]
      .filter(
        ({ held, request }) =>
          held && request.conversationId === conversationId,
      )
      .map(({ request }) => request)
  }

  /** What the user's message said about a held takeover, as if on its card. */
  answerFromMessage(id: string, outcome: 'done' | 'declined'): boolean {
    const entry = this.pending.get(id)
    if (!entry?.held) return false
    // The card may have been answered in the meantime, which counts.
    if (!entry.response) this.answer(id, { [outcome]: true })
    return true
  }

  private openIn(conversationId: string): PendingEntry[] {
    return [...this.pending.values()].filter(
      ({ response, request }) =>
        !response && request.conversationId === conversationId,
    )
  }

  private deliver(
    id: string,
    entry: PendingEntry,
    response: AskUserResponse,
  ): void {
    entry.onAnswered?.(response)
    if (entry.waiters.size > 0) {
      this.pending.delete(id)
      for (const waiter of [...entry.waiters]) waiter.answer(response)
    } else {
      // No call is waiting right now: hold the answer for the next one.
      entry.response = response
    }
    this.emit()
  }

  /** Oldest first, so surfaces show questions in the order they were asked. */
  list(conversationId?: string): AskUserRequest[] {
    return [...this.pending.values()]
      .filter((entry) => !entry.response)
      .map((entry) => entry.request)
      .filter(
        (request) =>
          conversationId === undefined ||
          request.conversationId === conversationId,
      )
      .sort((a, b) => a.createdAt - b.createdAt)
  }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  /**
   * Closes every question a conversation still has open, including answers
   * no call collected, and rejects waits pending on them. Called when the
   * conversation's run ends, so no card is left without an asker. With
   * `keepHeld` the run goes on and takeovers set aside for it stay open; only
   * the calls waiting on them end. Returns how many questions were closed.
   */
  withdrawConversation(
    conversationId: string,
    { keepHeld = false }: { keepHeld?: boolean } = {},
  ): number {
    const ids: string[] = []
    for (const [id, entry] of this.pending) {
      if (entry.request.conversationId !== conversationId) continue
      if (!keepHeld || !entry.held) ids.push(id)
      else for (const waiter of [...entry.waiters]) waiter.withdraw()
    }
    let visible = false
    for (const id of ids) {
      const entry = this.pending.get(id)
      if (!entry) continue
      this.pending.delete(id)
      if (!entry.response) visible = true
      for (const waiter of [...entry.waiters]) waiter.withdraw()
      runWithdrawn(entry)
    }
    if (visible) this.emit()
    for (const listener of this.withdrawnListeners) listener(conversationId)
    return ids.length
  }

  private withdrawUnlessWanted(id: string, entry: PendingEntry): void {
    if (entry.waiters.size > 0 || entry.held) return
    if (entry.returning === 0) this.withdraw(id)
    else this.endUnlessBack(id, entry)
  }

  private endUnlessBack(id: string, entry: PendingEntry): void {
    if (entry.request.conversationId || entry.waiters.size > 0) return
    clearTimeout(entry.goneTimer)
    entry.goneTimer = setTimeout(() => this.withdraw(id), this.clientGoneMs)
    entry.goneTimer.unref?.()
  }

  /**
   * Tells when a conversation's run ended or was interrupted, so an answer
   * given for that run can be forgotten. Returns the unsubscribe function.
   */
  onConversationWithdrawn(
    listener: (conversationId: string) => void,
  ): () => void {
    this.withdrawnListeners.add(listener)
    return () => {
      this.withdrawnListeners.delete(listener)
    }
  }

  /** Closes one question, or drops its answer if no call collected it. */
  withdraw(id: string): void {
    const entry = this.pending.get(id)
    if (!entry) return
    clearTimeout(entry.goneTimer)
    this.pending.delete(id)
    // Any other call waiting on the same question ends too.
    for (const waiter of [...entry.waiters]) waiter.withdraw()
    runWithdrawn(entry)
    if (!entry.response) this.emit()
  }

  private emit(): void {
    const snapshot = this.list()
    for (const listener of this.listeners) {
      try {
        listener(snapshot)
      } catch {
        // A broken subscriber (closed SSE stream) must not block the others.
      }
    }
  }
}

function runWithdrawn(entry: PendingEntry): void {
  const onWithdrawn = entry.onWithdrawn
  entry.onWithdrawn = undefined
  try {
    onWithdrawn?.()
  } catch {
    // Cleanup must not keep the other questions from closing.
  }
}

/** The process-wide broker shared by the tool, the routes and the phone proxy. */
export const askUserBroker = new AskUserBroker()

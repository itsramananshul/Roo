/**
 * The user's approval of one `mac_apps` step for agents that call over /mcp.
 *
 * Their client may abandon a call while the user is still thinking, and Roo
 * is not always told. So the wait ends before the client's call budget does,
 * the card stays open, and the agent repeats the step to pick the same
 * question up again. Only a call that is still waiting may act on the answer:
 *
 *   press -> card -> budget runs out -> "not answered yet, repeat the call"
 *   press again (same arguments) -> same card -> approved -> pressed once
 *   any other step -> the agent has moved on -> the card and a yes are dropped
 */

import { askUserBroker } from '../../lib/ask-user/ask-user-broker'

export interface MacAppsStep {
  conversationId: string
  /** The call's arguments; a repeated step has the same ones. */
  key: string
}

interface OpenApproval extends MacAppsStep {
  requestId: string
  question: string
  /** The call waiting for the answer now; the latest one if a retry overlaps. */
  waiting?: symbol
}

export class StepApprovals {
  private readonly open = new Set<OpenApproval>()

  /**
   * Drops the conversation's questions that no call waits on, unless `step`
   * repeats one of them.
   */
  beginStep(step: MacAppsStep): void {
    const own = [...this.open].filter(
      (entry) => entry.conversationId === step.conversationId,
    )
    if (own.some((entry) => entry.key === step.key)) return
    for (const entry of own) {
      if (!entry.waiting) askUserBroker.withdraw(entry.requestId)
    }
  }

  /** Yes, no, or what to tell the agent when this call must not act. */
  async ask(
    step: MacAppsStep,
    question: string,
    options: { signal?: AbortSignal; budgetMs?: number },
  ): Promise<boolean | { handBack: string }> {
    const { signal, budgetMs } = options
    if (signal?.aborted) return false
    const entry = this.find(step, question) ?? this.register(step, question)
    const call = Symbol('call')
    entry.waiting = call
    // Not the broker's own signal: an abandoned call that closes late must
    // not withdraw the question from the retry that took it over.
    const onAbort = () => {
      if (entry.waiting === call) askUserBroker.withdraw(entry.requestId)
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    try {
      const result = await askUserBroker.wait(entry.requestId, { budgetMs })
      if (result.status === 'answered') this.open.delete(entry)
      if (entry.waiting !== call) {
        return {
          handBack:
            'This step was repeated while it waited for the user, so this call did nothing. Use the result of the repeated call.',
        }
      }
      entry.waiting = undefined
      if (result.status === 'waiting') {
        return {
          handBack: `The user has not answered yet; the question is still open on their screen: ${question} Nothing was done. Call mac_apps again now with the same arguments to keep waiting. Do not do it another way and do not continue without the answer.`,
        }
      }
      return result.response.kind === 'approval' && result.response.approved
    } catch {
      // Withdrawn: Stop, the run ended, or the client closed the call.
      return false
    } finally {
      signal?.removeEventListener('abort', onAbort)
    }
  }

  private find(step: MacAppsStep, question: string): OpenApproval | undefined {
    return [...this.open].find(
      (entry) =>
        entry.conversationId === step.conversationId &&
        entry.key === step.key &&
        entry.question === question,
    )
  }

  private register(step: MacAppsStep, question: string): OpenApproval {
    const entry: OpenApproval = { ...step, question, requestId: '' }
    entry.requestId = askUserBroker.register(
      { conversationId: step.conversationId, kind: 'approval', question },
      Date.now(),
      { onWithdrawn: () => this.open.delete(entry) },
    ).id
    this.open.add(entry)
    return entry
  }
}

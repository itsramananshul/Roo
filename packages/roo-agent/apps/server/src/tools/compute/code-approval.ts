/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import type { ChatAccessMode } from '@roo/shared/schemas/agent'
import {
  type AskUserBroker,
  type AskUserResponse,
  askUserBroker,
} from '../../lib/ask-user/ask-user-broker'
import { sandboxConfinementSupported } from './confine'
import { type ComputeContext, type ComputeToolResult, fail } from './result'

/**
 * The question before code runs on the user's computer with nothing to confine
 * it, where it can do whatever the user can: `python`, `code_check` and `plot`
 * where confine.ts does not work (everywhere but macOS), and everywhere the
 * shell and the tools that change files in the chosen folder. (The browser tool `run`, whose script runs inside this server, has its
 * own question in lib/page-access.) In Auto and Manual mode:
 *
 *   tool call -> CodeApproval.run
 *     a yes or a no earlier in this run -> that answer
 *     nobody there to answer (a scheduled run) -> say no
 *     else -> approval card (the one ask_user and page-access show) -> wait
 *
 * One yes or no covers all of these until the run ends. Full access and confined platforms are never asked, and
 * neither are MCP clients without a conversation: they have no access mode.
 */

const CODE_TOOLS: ReadonlySet<string> = new Set([
  'python',
  'code_check',
  'plot',
])

/** Not confined on any platform. */
const NEVER_CONFINED_TOOLS: ReadonlySet<string> = new Set([
  'filesystem_bash',
  'filesystem_write',
  'filesystem_edit',
])

const QUESTION =
  'May the agent change files and run code and commands on your computer? Code and commands run with your permissions, so they can read and change your files and use the internet. A yes counts until this task ends.'

const NOBODY_THERE =
  'Nothing was done: changing files and running code or commands needs the user’s yes outside Full access, and nobody is there to answer in a scheduled run. Continue without it, and say at the end what you could not do and that this task needs Full access for it.'

/** What one conversation's current run has been asked. */
interface RunAnswer {
  approved?: boolean
  /** What to tell the agent after a no. */
  refusal?: string
  /** The open question, shared by calls made at the same time. */
  openId?: string
}

export interface ApprovalCall {
  tool: string
  args: { action?: string }
  /** Undefined counts as Full access, as everywhere else. */
  accessMode?: ChatAccessMode
  /** False when nobody can answer (a scheduled run). */
  attended?: boolean
}

export class CodeApproval {
  private readonly runs = new Map<string, RunAnswer>()
  private readonly broker: AskUserBroker
  private readonly confined: boolean
  /** Stops listening for the end of runs. */
  readonly close: () => void

  constructor(options: { broker?: AskUserBroker; confined?: boolean } = {}) {
    this.broker = options.broker ?? askUserBroker
    this.confined = options.confined ?? sandboxConfinementSupported()
    this.close = this.broker.onConversationWithdrawn((conversationId) =>
      this.runs.delete(conversationId),
    )
  }

  /**
   * The user switched to Full access, which answers an open question with yes.
   * The mode allowed it, not the user: back in Auto or Manual it is asked again.
   */
  allowForFullAccess(conversationId: string): void {
    const openId = this.runs.get(conversationId)?.openId
    if (openId === undefined) return
    this.broker.answer(openId, { approved: true })
    this.runs.delete(conversationId)
  }

  /** Runs `work`, after the user's yes when it needs one. */
  async run(
    call: ApprovalCall,
    ctx: ComputeContext,
    work: (ctx: ComputeContext) => Promise<ComputeToolResult>,
  ): Promise<ComputeToolResult> {
    const started = Date.now()
    const refusal = await this.refusal(call, ctx)
    if (refusal) return fail(refusal)
    if (ctx.callBudgetMs === undefined) return await work(ctx)
    // The client's clock also ran while the user was thinking.
    const callBudgetMs = Math.max(1, ctx.callBudgetMs - (Date.now() - started))
    return await work({ ...ctx, callBudgetMs })
  }

  /** Why the call may not go on; undefined when it may. */
  private async refusal(
    call: ApprovalCall,
    ctx: ComputeContext,
  ): Promise<string | undefined> {
    if (!ctx.conversationId || !this.needsYes(call)) return undefined
    if (call.attended === false) return NOBODY_THERE
    return await this.ask(ctx.conversationId, ctx)
  }

  private needsYes({ tool, args, accessMode = 'full' }: ApprovalCall): boolean {
    if (accessMode === 'full') return false
    if (NEVER_CONFINED_TOOLS.has(tool)) return true
    if (this.confined) return false
    if (!CODE_TOOLS.has(tool)) return false
    // These two only collect or end what an approved call started.
    return args.action !== 'wait' && args.action !== 'restart'
  }

  /** Undefined after a yes; otherwise what to tell the agent. */
  private async ask(
    conversationId: string,
    { signal, callBudgetMs }: ComputeContext,
  ): Promise<string | undefined> {
    const run = this.runs.get(conversationId) ?? {}
    this.runs.set(conversationId, run)
    if (run.approved) return undefined
    if (run.refusal) return run.refusal

    run.openId ??= this.broker.register(
      { conversationId, kind: 'approval', question: QUESTION },
      Date.now(),
      {
        onAnswered: (response) => {
          run.openId = undefined
          run.refusal = refusalFor(response)
          run.approved = run.refusal === undefined
        },
        onWithdrawn: () => {
          run.openId = undefined
        },
      },
    ).id
    const id = run.openId
    try {
      const result = await this.broker.wait(id, {
        signal,
        budgetMs: callBudgetMs,
      })
      if (result.status === 'answered') {
        return refusalFor(result.response)
      }
    } catch {
      return 'The question whether you may do this was closed without an answer, so nothing was done.'
    }
    return `Nothing was done yet: Roo is asking the user whether you may change files and run code and commands on their computer, and they have not answered. Call ask_user_wait with id "${id}" now to keep waiting, and repeat this call only if they approve.`
  }
}

/** Undefined for a yes. */
function refusalFor(response: AskUserResponse): string | undefined {
  if (response.kind === 'approval' && response.approved) return undefined
  const note = response.kind === 'approval' ? response.note : undefined
  return `The user said no, so this did not run. Do not try to do the same another way; continue without it, or say what you could not do.${note ? ` Their note: ${note}` : ''}`
}

/** The process-wide approval shared by the native and the MCP tools. */
export const codeApproval = new CodeApproval()

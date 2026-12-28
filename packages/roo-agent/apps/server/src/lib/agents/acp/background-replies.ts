/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import type { AcpxIdleUpdate } from '@roo/acpx-ai-provider'
import type { AcpSessionRecord, AcpSessionStore } from 'acpx/runtime'
import { logger } from '../../logger'

/** What an ACP agent said after its turn had already ended. */
export interface AcpBackgroundReply {
  agentId: string
  conversationId: string
  /** The same for one answer that is reported again because it grew. */
  replyId: string
  /** The whole answer so far. */
  text: string
}

type Session = Pick<AcpBackgroundReply, 'agentId' | 'conversationId'>

/** Text of an agent, put together from the pieces it came in. */
interface Said {
  text: string
  /** The agent did something else since: more text is a paragraph of its own. */
  isInterrupted: boolean
}

interface Watch extends Session, Said {
  replyId: string
  /** The part of `text` that was reported. */
  reported: string
  changedAt: number
  timer?: ReturnType<typeof setTimeout>
}

/** An agent writes in small pieces; a shorter wait would report each of them. */
const QUIET_MS = 1_500
/** Silence after which more text is an answer of its own. */
const NEXT_REPLY_MS = 5_000

const INTERRUPTIONS = new Set(['tool_call', 'agent_thought_chunk'])

function textOf({ sessionUpdate, content }: AcpxIdleUpdate): string {
  if (sessionUpdate !== 'agent_message_chunk') return ''
  const { type, text } = (content ?? {}) as { type?: unknown; text?: unknown }
  return type === 'text' && typeof text === 'string' ? text : ''
}

function addText(said: Said, text: string): void {
  if (said.isInterrupted && said.text) said.text += '\n\n'
  said.isInterrupted = false
  said.text += text
}

function endsWithPrompt(record: AcpSessionRecord): boolean {
  const last = record.messages?.at(-1)
  return typeof last === 'object' && last !== null && 'User' in last
}

/**
 * Reports what agents say between their turns, for example once a background
 * task has finished. The text is put together from the agent's own updates:
 * acpx cuts it in the session record it saves.
 *
 *   turn ends ──▶ watch() ──▶ heard()… ──▶ flush() after a pause ──▶ listeners
 *                                 next prompt in ──▶ finish()
 */
export class BackgroundReplies {
  private readonly listeners = new Set<(reply: AcpBackgroundReply) => void>()
  private readonly watches = new Map<string, Watch>()
  /**
   * What agents said after acpx had ended their turn, but before Roo had: the
   * watch that is about to start takes it over.
   */
  private readonly early = new Map<string, Said>()

  constructor(
    private readonly quietMs = QUIET_MS,
    private readonly nextReplyMs = NEXT_REPLY_MS,
  ) {}

  subscribe(listener: (reply: AcpBackgroundReply) => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  /** A turn has ended: from here on, more text is a late answer. */
  watch(sessionKey: string, { agentId, conversationId }: Session): void {
    const early = this.early.get(sessionKey)
    this.forget(sessionKey)
    const watch: Watch = {
      agentId,
      conversationId,
      replyId: crypto.randomUUID(),
      text: early?.text ?? '',
      isInterrupted: early?.isInterrupted ?? false,
      reported: '',
      changedAt: Date.now(),
    }
    this.watches.set(sessionKey, watch)
    this.reportOnceQuiet(sessionKey, watch)
  }

  /** Called with every update an agent sends while acpx runs no turn. */
  heard(sessionKey: string, update: AcpxIdleUpdate, isRunning: boolean): void {
    const watch = this.watches.get(sessionKey)
    let said: Said | undefined = watch
    if (!said) {
      if (!isRunning) return
      said = this.early.get(sessionKey) ?? { text: '', isInterrupted: false }
      this.early.set(sessionKey, said)
    }
    if (INTERRUPTIONS.has(update.sessionUpdate)) said.isInterrupted = true
    const text = textOf(update)
    if (!text) return
    if (watch) this.startNextReply(watch)
    addText(said, text)
    if (watch) this.reportOnceQuiet(sessionKey, watch)
  }

  /**
   * Called with every record acpx saves. One that ends with a prompt means the
   * next turn has begun: what follows belongs to it, and what came before the
   * first prompt was no answer to anything.
   */
  saved(record: AcpSessionRecord, isRunning: boolean): void {
    if (!isRunning || !endsWithPrompt(record)) return
    const sessionKey = record.name || record.acpxRecordId
    this.early.delete(sessionKey)
    this.finish(sessionKey)
  }

  /** Reports what is there now, without waiting for the answer to end. */
  flush(sessionKey: string): void {
    const watch = this.watches.get(sessionKey)
    if (!watch) return
    clearTimeout(watch.timer)
    watch.timer = undefined
    const text = watch.text.trim()
    if (text === watch.reported) return
    watch.reported = text
    const { agentId, conversationId, replyId } = watch
    for (const listener of [...this.listeners]) {
      try {
        listener({ agentId, conversationId, replyId, text })
      } catch (error) {
        logger.warn('Background ACP reply listener failed', {
          agentId,
          conversationId,
          error: error instanceof Error ? error.message : String(error),
        })
      }
    }
  }

  /** The session is over: reports what is there and stops watching it. */
  finish(sessionKey: string): void {
    this.flush(sessionKey)
    this.watches.delete(sessionKey)
  }

  /** Stopped or deleted: nothing more of this session is reported. */
  forget(sessionKey: string): void {
    clearTimeout(this.watches.get(sessionKey)?.timer)
    this.watches.delete(sessionKey)
    this.early.delete(sessionKey)
  }

  /** The same for every session `isMeant` picks. */
  forgetWhere(isMeant: (sessionKey: string) => boolean): void {
    for (const sessionKey of [...this.watches.keys(), ...this.early.keys()]) {
      if (isMeant(sessionKey)) this.forget(sessionKey)
    }
  }

  /** After a long silence, more text is another answer. */
  private startNextReply(watch: Watch): void {
    const now = Date.now()
    if (
      watch.reported !== '' &&
      watch.reported === watch.text.trim() &&
      now - watch.changedAt > this.nextReplyMs
    ) {
      watch.replyId = crypto.randomUUID()
      watch.text = ''
      watch.reported = ''
    }
    watch.changedAt = now
  }

  private reportOnceQuiet(sessionKey: string, watch: Watch): void {
    clearTimeout(watch.timer)
    watch.timer = undefined
    if (watch.text.trim() === watch.reported) return
    watch.timer = setTimeout(() => this.flush(sessionKey), this.quietMs)
    watch.timer.unref?.()
  }
}

/** A session store that also reports every record acpx saves. */
export class ObservedAcpSessionStore implements AcpSessionStore {
  constructor(
    private readonly base: AcpSessionStore,
    private readonly onSave: (record: AcpSessionRecord) => void,
  ) {}

  load(sessionId: string): Promise<AcpSessionRecord | undefined> {
    return this.base.load(sessionId)
  }

  async save(record: AcpSessionRecord): Promise<void> {
    await this.base.save(record)
    this.onSave(record)
  }
}

/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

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

interface Watch extends Session {
  replyId: string
  /** The agent's text before this answer. */
  before: string
  /** The agent's text with this answer, as last saved. */
  all: string
  text: string
  /** The part of `text` that was reported. */
  reported: string
  changedAt: number
  timer?: ReturnType<typeof setTimeout>
}

/**
 * acpx saves at most every 500 ms while an agent writes, so a shorter wait
 * would report every piece of an answer by itself.
 */
const QUIET_MS = 1_500
/** Silence after which more text is an answer of its own. */
const NEXT_REPLY_MS = 5_000

/** The agent's own text in the conversation acpx saves, in order. */
export function agentConversationText(record: AcpSessionRecord): string {
  const texts: string[] = []
  for (const message of record.messages ?? []) {
    if (!message || typeof message !== 'object' || !('Agent' in message)) {
      continue
    }
    const agent = message.Agent as { content?: Array<{ Text?: unknown }> }
    for (const part of agent?.content ?? []) {
      if (typeof part?.Text === 'string' && part.Text.length > 0) {
        texts.push(part.Text)
      }
    }
  }
  return texts.join('\n\n')
}

function endsWithPrompt(record: AcpSessionRecord): boolean {
  const last = record.messages?.at(-1)
  return typeof last === 'object' && last !== null && 'User' in last
}

/**
 * Reports what agents say between their turns, for example once a background
 * task has finished. acpx has no event for it: the text only appears in the
 * session record it saves.
 */
export class BackgroundReplies {
  private readonly listeners = new Set<(reply: AcpBackgroundReply) => void>()
  private readonly watches = new Map<string, Watch>()
  /** The agent's text as last saved, of sessions that are running a turn. */
  private readonly running = new Map<string, string>()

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
    const before = this.running.get(sessionKey)
    this.forget(sessionKey)
    if (before === undefined) return
    this.watches.set(sessionKey, {
      agentId,
      conversationId,
      replyId: crypto.randomUUID(),
      before,
      all: before,
      text: '',
      reported: '',
      changedAt: 0,
    })
  }

  /** Called with every record acpx saves. */
  saved(record: AcpSessionRecord, isRunning: boolean): void {
    const sessionKey = record.name || record.acpxRecordId
    const watch = this.watches.get(sessionKey)
    if (!isRunning && !watch) return
    const all = agentConversationText(record)
    if (watch) this.update(watch, all)
    if (!isRunning) {
      if (watch) this.reportOnceQuiet(sessionKey, watch)
      return
    }
    this.running.set(sessionKey, all)
    // The next prompt is in: what follows belongs to its turn.
    if (watch && endsWithPrompt(record)) this.finish(sessionKey)
  }

  /** Reports what is there now, without waiting for the answer to end. */
  flush(sessionKey: string): void {
    const watch = this.watches.get(sessionKey)
    if (!watch) return
    clearTimeout(watch.timer)
    watch.timer = undefined
    if (watch.text === watch.reported) return
    watch.reported = watch.text
    const { agentId, conversationId, replyId, text } = watch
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
    this.running.delete(sessionKey)
  }

  /** The same for every session `isMeant` picks. */
  forgetWhere(isMeant: (sessionKey: string) => boolean): void {
    for (const sessionKey of [...this.watches.keys(), ...this.running.keys()]) {
      if (isMeant(sessionKey)) this.forget(sessionKey)
    }
  }

  private update(watch: Watch, all: string): void {
    if (all === watch.all) return
    const now = Date.now()
    const isNext =
      watch.text !== '' &&
      watch.text === watch.reported &&
      now - watch.changedAt > this.nextReplyMs &&
      all.startsWith(watch.all)
    if (isNext || !all.startsWith(watch.before)) {
      // Another answer, or acpx dropped its oldest messages.
      watch.before = isNext ? watch.all : all
      watch.replyId = crypto.randomUUID()
      watch.reported = ''
    }
    watch.all = all
    watch.text = all.slice(watch.before.length).trim()
    watch.changedAt = now
  }

  private reportOnceQuiet(sessionKey: string, watch: Watch): void {
    clearTimeout(watch.timer)
    watch.timer = undefined
    if (watch.text === watch.reported) return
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

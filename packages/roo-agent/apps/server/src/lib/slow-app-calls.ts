/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Calls to connected apps that take long. Nothing cuts such a call off, but
 * when a connection dies without a word its answer never comes. So the agent
 * hears about it after a while and decides: the call goes on, and the same call
 * made again waits for that one instead of doing the action twice.
 */

import { parkKey } from '@roo/browser-mcp/tools/parked-work'

/**
 * How long the agent waits before it hears that there is no answer yet.
 * Overridable in tests only.
 */
export const appCallTiming = { checkInMs: 5 * 60_000 }

/** How long an answer nobody came back for is kept. */
const KEEP_ANSWER_MS = 60 * 60_000

type AppResult = { content?: unknown }

export interface AppCall<T> {
  /** Calls of others never share an answer. */
  caller: string | undefined
  tool: string
  args: Record<string, unknown>
  start: (signal: AbortSignal) => Promise<T>
  /** Ends the call while the agent waits for it. */
  signal?: AbortSignal
  /** The user's Stop, which also ends a call the agent does not wait for. */
  stop?: AbortSignal
}

interface Running {
  answer: Promise<unknown>
  ending: AbortController
  startedAt: number
  isAnswered: boolean
  waiters: number
}

const LATE = Symbol('late')

function minutes(ms: number): string {
  const count = Math.max(1, Math.round(ms / 60_000))
  return `${count} minute${count === 1 ? '' : 's'}`
}

function withNote<T extends AppResult>(result: T, text: string): T {
  if (!Array.isArray(result?.content)) return result
  return { ...result, content: [...result.content, { type: 'text', text }] }
}

export class SlowAppCalls {
  /** Calls the agent has heard are still going, by what was asked. */
  private readonly late = new Map<string, Running[]>()

  async run<T extends AppResult>(call: AppCall<T>): Promise<T> {
    const key = parkKey(call.tool, 0, call.caller, call.args)
    const waiting = this.late.get(key)
    const running =
      waiting?.find(({ waiters }) => waiters === 0) ??
      waiting?.[0] ??
      this.start(key, call)
    const wasAnswered = running.isAnswered

    const { signal } = call
    const end = () => running.ending.abort(signal?.reason)
    if (signal?.aborted) end()
    signal?.addEventListener('abort', end, { once: true })
    let timer: ReturnType<typeof setTimeout> | undefined
    const checkIn = new Promise<typeof LATE>((resolve) => {
      timer = setTimeout(() => resolve(LATE), appCallTiming.checkInMs)
    })
    running.waiters += 1
    try {
      const answer = await Promise.race([running.answer, checkIn])
      if (answer === LATE) {
        this.keep(key, running)
        return this.stillGoing(running) as unknown as T
      }
      this.forget(key, running)
      if (!wasAnswered) return answer as T
      return withNote(
        answer as T,
        `This answers the call from ${minutes(Date.now() - running.startedAt)} ago. The same call again starts a new one.`,
      )
    } catch (error) {
      this.forget(key, running)
      throw error
    } finally {
      running.waiters -= 1
      clearTimeout(timer)
      signal?.removeEventListener('abort', end)
    }
  }

  private start<T>(key: string, { start, stop }: AppCall<T>): Running {
    const ending = new AbortController()
    const running: Running = {
      answer: start(ending.signal),
      ending,
      startedAt: Date.now(),
      isAnswered: false,
      waiters: 0,
    }
    const onStop = () => {
      ending.abort(stop?.reason)
      this.forget(key, running)
    }
    stop?.addEventListener('abort', onStop, { once: true })
    const onAnswer = () => {
      running.isAnswered = true
      stop?.removeEventListener('abort', onStop)
      if (running.waiters > 0) return
      setTimeout(() => this.forget(key, running), KEEP_ANSWER_MS).unref()
    }
    running.answer.then(onAnswer, onAnswer)
    return running
  }

  private keep(key: string, running: Running): void {
    const calls = this.late.get(key) ?? []
    if (!calls.includes(running)) this.late.set(key, [...calls, running])
  }

  private forget(key: string, running: Running): void {
    const left = this.late.get(key)?.filter((call) => call !== running)
    if (left?.length) this.late.set(key, left)
    else this.late.delete(key)
  }

  private stillGoing({ startedAt }: Running) {
    const text = `No answer from the app yet, after ${minutes(Date.now() - startedAt)}. The call is still going, and its action may already have been carried out, so do not start it in another way. To wait on, make exactly the same call again: that waits for this one and does not start a second one. If it seems stuck, check in the app whether the action went through, or go on without it and tell the user.`
    return { content: [{ type: 'text' as const, text }] }
  }
}

/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Waits out a model provider that is busy or cannot be reached, so a limit per
 * minute or a short outage does not end a long job.
 */

import { parseChatErrorEnvelope } from '@roo/shared/schemas/chat-error'
import { waitNamedIn } from '../../agent/chat-error'
import { SLEEP_GAP_MS } from '../../agent/model-stream-watchdog'
import type { StatusLine } from './conversation-runs'

export const OUTAGE_LIMITS = {
  /** How long to keep trying when the provider does not say how long to wait. */
  KEEP_TRYING_MS: 10 * 60_000,
  /** The same for a model on this computer: one not running stays that way. */
  KEEP_TRYING_LOCAL_MS: 15_000,
  /** The longest wait a provider can ask for. A limit per day is reported. */
  LONGEST_ASKED_MS: 60 * 60_000,
  BASE_DELAY_MS: 1_000,
  MAX_DELAY_MS: 60_000,
  /** Shorter waits are over before anybody has read about them. */
  SAY_FROM_MS: 5_000,
} as const

/** Replaced in tests, so that minutes pass at once. */
export interface OutageClock {
  now(): number
  /** Resolves at `time`, or when `signal` aborts. */
  sleepUntil(time: number, signal: AbortSignal): Promise<void>
}

const SLEEP_STEP_MS = 1_000

const systemClock: OutageClock = {
  now: Date.now,
  // In steps, because a timer stands still while the computer sleeps.
  async sleepUntil(time, signal) {
    while (!signal.aborted && Date.now() < time) {
      await new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(timer)
          signal.removeEventListener('abort', done)
          resolve()
        }
        const timer = setTimeout(
          done,
          Math.min(SLEEP_STEP_MS, time - Date.now()),
        )
        signal.addEventListener('abort', done, { once: true })
      })
    }
  },
}

/** Why the provider did not answer, as far as waiting depends on it. */
export interface PassingFailure {
  /** How long the provider asks to wait. */
  retryAfterSeconds?: number
  /** Nothing answered at all, not even with a refusal. */
  isUnreachable: boolean
}

/** Status codes a server uses for "try again" without saying overloaded. */
const TRANSIENT_STATUS = new Set([408, 409, 425, 429])

/** Network failures that surface as unclassified errors mid-stream. */
const TRANSIENT_TEXT =
  /overloaded|econnreset|etimedout|econnrefused|epipe|enotfound|eai_again|socket hang up|fetch failed|network error|terminated|other side closed|timed out|temporarily unavailable|without a finish reason/i

/**
 * The failure in a turn's error chunk if it passes by itself. Only the
 * classified envelope the native agent emits (agent/chat-error.ts) is trusted:
 * auth, credit, configuration, context-length and content-filter errors never
 * pass, and neither does an unclassified error with a client-error status.
 */
export function passingFailure(errorText: string): PassingFailure | undefined {
  const error = parseChatErrorEnvelope(errorText)
  if (!error) return undefined
  const { code, statusCode, retryAfterSeconds } = error
  const failure = {
    retryAfterSeconds,
    isUnreachable: code === 'connection_failed',
  }
  if (
    code === 'rate_limited' ||
    code === 'provider_unavailable' ||
    code === 'connection_failed'
  ) {
    return failure
  }
  if (code !== 'unknown') return undefined
  if (statusCode !== undefined) {
    if (TRANSIENT_STATUS.has(statusCode)) return failure
    if (statusCode < 500) return undefined
  }
  return TRANSIENT_TEXT.test(`${error.message}\n${error.details ?? ''}`)
    ? failure
    : undefined
}

/** What coding agents end a turn with once their own retries are used up. */
const AGENT_GAVE_UP = new RegExp(
  [
    '\\b(?:api error|error|status|code|http)\\W{0,4}(?:429|5\\d\\d)\\b',
    '\\b(?:429|5\\d\\d) (?:too many|internal|bad gateway|service|gateway|overloaded)',
    'overloaded',
    'rate.?limit',
    'too many requests',
    'connection (?:error|reset|closed|lost|timed out)',
    'network error',
    'fetch failed',
    'socket hang up',
    'econn(?:reset|refused|aborted)|etimedout|enotfound|eai_again',
    'stream disconnected',
    'request timed out',
    'internal server error',
    'service (?:is )?(?:temporarily |currently )?unavailable',
  ].join('|'),
  'i',
)

/** What no wait of minutes helps with, also when it is called a rate limit. */
const NEEDS_THE_USER =
  /usage limit|hit your .{0,20}limit|(?:hour|daily|weekly|monthly|session) limit|quota|credits?\b|billing|balance|spend (?:cap|limit)|upgrade to|api key|unauthori[sz]ed|authenticat|log ?in\b|sign(?:ed)? ?in\b/i

/**
 * The same for the plain text a coding agent ends its turn with. A usage limit
 * of the user's plan and a sign-in are no passing failures.
 */
export function passingAgentFailure(
  errorText: string,
): PassingFailure | undefined {
  if (!AGENT_GAVE_UP.test(errorText) || NEEDS_THE_USER.test(errorText)) {
    return undefined
  }
  return { retryAfterSeconds: waitNamedIn(errorText), isUnreachable: false }
}

/** `14:05`, on the clock of this computer. */
function timeOfDay(time: number): string {
  const date = new Date(time)
  return [date.getHours(), date.getMinutes()]
    .map((part) => String(part).padStart(2, '0'))
    .join(':')
}

/**
 * One outage in one run, from the first failure until the model has answered
 * whole again. The user reads one line about it, however often it is tried.
 */
export class ProviderOutage {
  // Only the waits count. The time since the first failure can hold a night in
  // which the computer slept.
  private waited = 0
  private attempts = 0
  private line: StatusLine | undefined
  private shown = ''

  constructor(
    private readonly openLine: (text: string) => StatusLine | undefined,
    private readonly clock: OutageClock = systemClock,
  ) {}

  /** Waits until the next try is due. False when there is none any more. */
  async wait(
    failure: PassingFailure,
    isLocal: boolean,
    signal: AbortSignal,
  ): Promise<boolean> {
    if (signal.aborted) return false
    const now = this.clock.now()
    const asked = (failure.retryAfterSeconds ?? 0) * 1000
    const keepTrying =
      isLocal && failure.isUnreachable
        ? OUTAGE_LIMITS.KEEP_TRYING_LOCAL_MS
        : OUTAGE_LIMITS.KEEP_TRYING_MS
    if (this.waited >= keepTrying || asked > OUTAGE_LIMITS.LONGEST_ASKED_MS) {
      this.line?.end()
      this.line = undefined
      return false
    }
    const backoff = OUTAGE_LIMITS.BASE_DELAY_MS * 2 ** this.attempts
    const delay = Math.max(Math.min(backoff, OUTAGE_LIMITS.MAX_DELAY_MS), asked)
    this.attempts += 1
    this.waited += delay
    if (delay >= OUTAGE_LIMITS.SAY_FROM_MS) this.say(failure, now + delay)
    await this.clock.sleepUntil(now + delay, signal)
    if (this.clock.now() - now - delay > SLEEP_GAP_MS) {
      // The computer slept: a new start, and the network is seldom back yet.
      this.waited = 0
      this.attempts = 0
    }
    return !signal.aborted
  }

  /** The model has answered: the next failure is a new outage. */
  over(): void {
    this.line?.end()
    this.line = undefined
    this.shown = ''
    this.waited = 0
    this.attempts = 0
  }

  private say({ isUnreachable }: PassingFailure, until: number): void {
    const time = timeOfDay(until)
    if (time === this.shown) return
    this.shown = time
    if (this.line) {
      this.line.add(`, ${time}`)
      return
    }
    const what = isUnreachable
      ? 'The model provider can’t be reached'
      : 'The model provider is busy'
    this.line = this.openLine(`${what}. Roo goes on by itself at ${time}`)
  }
}

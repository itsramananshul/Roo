/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { RooAgentError } from './roo-agent-error'

/*
 * Which errors came from an agent. They are marked where they enter Roo: the
 * calls to an agent, its reply stream and the probe. Their words can hold
 * keys, so they are also remembered, in memory only, to recognise a later
 * error that quotes them.
 */

/** How many errors are remembered, and how many characters of one and of all. */
const MAX_ERRORS = 200
const MAX_CHARS_PER_ERROR = 20_000
const MAX_CHARS = 100_000
/** How many texts and other values of one error are looked at. */
const MAX_VALUES_PER_ERROR = 500
/** The longest message and stack of an error that are compared with it. */
const MAX_COMPARED_CHARS = 5_000
/** An error that quotes an agent follows within seconds. */
const QUOTED_WITHIN_MS = 60_000
/** Roo's own errors hold a few others at most. */
const MAX_CHAIN = 20

/** What the errors of the libraries, the system and the agents carry. */
export interface ErrorPart {
  message?: unknown
  detailCode?: unknown
  code?: unknown
  exitCode?: unknown
  data?: unknown
  acp?: unknown
  cause?: unknown
  /** The errors in an AggregateError. */
  errors?: unknown
}

const marked = new WeakSet<object>()
/** What agents said, one entry for each error, oldest first. */
const memory: { said: string; parts: string[]; at: number }[] = []
/** When the newest words were said that are not, or no longer, remembered. */
let forgottenAt = 0

/** Marks an error of an agent, with its causes, and remembers its words. */
export function markAgentError(error: unknown): void {
  const { texts, complete } = textsOf(error)
  const now = Date.now()
  if (!complete) forgottenAt = now
  if (texts.length === 0) return
  const said = `\n${texts.join('\n')}\n`
  const known = memory.findIndex((entry) => entry.said === said)
  if (known >= 0) memory.splice(known, 1)
  memory.push({ said, parts: tellingParts(said), at: now })
  let chars = memory.reduce((sum, entry) => sum + entry.said.length, 0)
  while (chars > MAX_CHARS || memory.length > MAX_ERRORS) {
    const oldest = memory.shift()
    if (!oldest) return
    chars -= oldest.said.length
    forgottenAt = Math.max(forgottenAt, oldest.at)
  }
}

/** The texts in an error, which it marks on the way, up to a fixed amount. */
function textsOf(error: unknown): { texts: string[]; complete: boolean } {
  const texts: string[] = []
  const values: unknown[] = [error]
  let chars = 0
  for (let i = 0; i < values.length; i++) {
    const value = values[i]
    if (i >= MAX_VALUES_PER_ERROR) return { texts, complete: false }
    if (typeof value === 'string') {
      chars += value.length + 1
      if (chars > MAX_CHARS_PER_ERROR) return { texts, complete: false }
      if (value) texts.push(value)
      continue
    }
    if (!value || typeof value !== 'object' || marked.has(value)) continue
    const { message, cause, errors } = value as ErrorPart
    values.push(cause, errors)
    // Roo's or the platform's own words, such as those of a stop.
    if (value instanceof DOMException || value instanceof RooAgentError)
      continue
    marked.add(value)
    const isList = Array.isArray(value)
    const names = isList ? [] : Object.keys(value)
    if ((isList ? value : names).length > MAX_VALUES_PER_ERROR) {
      return { texts, complete: false }
    }
    values.push(message, ...names.filter(isTelling), ...Object.values(value))
  }
  return { texts, complete: true }
}

/** The same object, whose calls mark what they fail with. */
export function markAgentErrors<T extends object>(target: T): T {
  return new Proxy(target, {
    get(_, property) {
      const value = Reflect.get(target, property, target)
      if (typeof value !== 'function') return value
      return (...args: unknown[]) => {
        try {
          const result = value.apply(target, args)
          return result instanceof Promise ? result.catch(fail) : result
        } catch (error) {
          return fail(error)
        }
      }
    },
  })
}

function fail(error: unknown): never {
  markAgentError(error)
  throw error
}

/** Whether an error is an agent's, holds one, or holds too many to look at. */
export function isMarked(error: unknown): boolean {
  const chain = errorChain(error)
  return chain.length >= MAX_CHAIN || chain.some((part) => marked.has(part))
}

/**
 * Whether an error may quote an agent. An error too long to compare quickly
 * may, and so may any just after an agent said more than is remembered.
 */
export function mayQuoteAgent(error: Error): boolean {
  const age = Date.now() - forgottenAt
  // Below 0 when the computer's clock was set back.
  if (age >= 0 && age < QUOTED_WITHIN_MS) return true
  const message = String(error.message)
  // The steps are names in Roo's code, which an agent's own stack can share.
  const steps = stackSteps(error)
  const stack = steps ?? String(error.stack)
  if (message.length + stack.length > MAX_COMPARED_CHARS) return true
  return (
    quotesAgent(message) ||
    quotesAgent(stack, steps === undefined ? undefined : hasDigit)
  )
}

/**
 * The steps of an error's stack. The message comes first in a stack and can
 * look like a step, so it is cut off. Undefined for a stack that does not
 * start with the message, because one of them was changed later.
 */
export function stackSteps({ message, stack }: Error): string | undefined {
  if (typeof message !== 'string' || typeof stack !== 'string') return undefined
  const head = /^\w*(: )?/.exec(stack)?.[0] ?? ''
  const steps = stack.slice(head.length + message.length)
  return stack.startsWith(message, head.length) && /^(\n {4}at |$)/.test(steps)
    ? steps
    : undefined
}

/** An error, with its causes and the errors it collects. */
export function errorChain(error: unknown): ErrorPart[] {
  const chain = new Set<ErrorPart>()
  const left = [error]
  while (left.length > 0 && chain.size < MAX_CHAIN) {
    const part = left.shift() as ErrorPart | undefined
    if (!part || typeof part !== 'object' || chain.has(part)) continue
    chain.add(part)
    left.push(part.cause)
    if (Array.isArray(part.errors))
      left.push(...part.errors.slice(0, MAX_CHAIN))
  }
  return [...chain]
}

/** Whether a text is one an agent said, or shares a telling part with one. */
function quotesAgent(text: string, counts = (_: string) => true): boolean {
  if (!text) return false
  const own = tellingWords(text).filter(counts)
  return memory.some(
    ({ said, parts }) =>
      said.includes(`\n${text}\n`) ||
      own.some((word) => said.includes(word)) ||
      parts.some((part) => text.includes(part) && counts(part)),
  )
}

/** The lines and words of what an agent said that another text can hold. */
function tellingParts(said: string): string[] {
  const lines = said.split('\n').map((line) => line.trim())
  return [...new Set([...lines.filter(isTelling), ...tellingWords(said)])]
}

function tellingWords(text: string): string[] {
  return text.split(/[^\w-]+/).filter(isTelling)
}

/** Whether a text says where it is from: long, or like a key. */
function isTelling(text: string): boolean {
  return text.length >= 16 || (text.length >= 8 && hasDigit(text))
}

function hasDigit(text: string): boolean {
  return /\d/.test(text)
}

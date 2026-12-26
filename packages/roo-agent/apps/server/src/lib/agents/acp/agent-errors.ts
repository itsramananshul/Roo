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

/** How much of the agents' words is remembered. The newest always is. */
const MAX_REMEMBERED_CHARS = 1_000_000
/** How much of one text is cut into parts, which is slow for a huge one. */
const MAX_CUT_CHARS = 50_000

/** What the errors of the libraries, the system and the agents carry. */
export interface ErrorPart {
  message?: unknown
  detailCode?: unknown
  code?: unknown
  exitCode?: unknown
  data?: unknown
  acp?: unknown
  cause?: unknown
}

const marked = new WeakSet<object>()
/** What agents said, oldest first, with its telling parts once needed. */
const words = new Map<string, string[] | undefined>()
let wordChars = 0

/** Marks an error of an agent, with its causes, and remembers its words. */
export function markAgentError(error: unknown): void {
  for (const part of errorChain(error)) {
    // Roo's or the platform's own words, such as those of a stop.
    if (part instanceof DOMException || part instanceof RooAgentError) continue
    marked.add(part)
    remember([part.message, part])
  }
  if (typeof error === 'string') remember(error)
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

/** Whether an error is an agent's, was caused by one, or quotes one. */
export function isMarked(error: unknown): boolean {
  if (errorChain(error).some((part) => marked.has(part))) return true
  if (!(error instanceof Error)) return false
  if (quotesAgent(String(error.message))) return true
  // The steps are names in Roo's code, which an agent's own stack can share.
  const steps = stackSteps(error)
  return steps === undefined
    ? quotesAgent(String(error.stack))
    : quotesAgent(steps, (word) => /\d/.test(word))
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

/** An error and its causes. */
export function errorChain(error: unknown): ErrorPart[] {
  const chain: ErrorPart[] = []
  let current = error
  while (current && typeof current === 'object' && chain.length < 5) {
    chain.push(current as ErrorPart)
    current = (current as ErrorPart).cause
  }
  return chain
}

/** Remembers every text in a value. */
function remember(value: unknown): void {
  try {
    JSON.stringify(value, (key, part) => {
      if (isTelling(key)) rememberText(key)
      if (typeof part === 'string') rememberText(part)
      return part
    })
  } catch {
    // A value that contains itself: the texts up to there are remembered.
  }
}

function rememberText(text: string): void {
  if (words.delete(text)) wordChars -= text.length
  words.set(text, undefined)
  wordChars += text.length
  for (const oldest of words.keys()) {
    if (wordChars <= MAX_REMEMBERED_CHARS || oldest === text) return
    words.delete(oldest)
    wordChars -= oldest.length
  }
}

/** Whether a text is one an agent said, or shares a telling part with one. */
function quotesAgent(text: string, counts = (_: string) => true): boolean {
  if (words.has(text)) return true
  const own = tellingWords(text).filter(counts)
  for (const [said, known] of words) {
    if (own.some((word) => said.includes(word))) return true
    const parts = known ?? tellingParts(said)
    if (!known) words.set(said, parts)
    if (parts.some((part) => text.includes(part) && counts(part))) return true
  }
  return false
}

/** The lines and words of what an agent said that another text can hold. */
function tellingParts(said: string): string[] {
  const text = said.slice(0, MAX_CUT_CHARS)
  const lines = text.split('\n').map((line) => line.trim())
  return [...new Set([...lines.filter(isTelling), ...tellingWords(text)])]
}

function tellingWords(text: string): string[] {
  return text.split(/[^\w-]+/).filter(isTelling)
}

/** Whether a text says where it is from: long, or like a key. */
function isTelling(text: string): boolean {
  return text.length >= 16 || (text.length >= 8 && /\d/.test(text))
}

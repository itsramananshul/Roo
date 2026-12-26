/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { existsSync, statSync } from 'node:fs'
import { basename } from 'node:path'
import { expandHome } from '../../expand-home'
import {
  type ErrorPart,
  errorChain,
  isMarked,
  mayQuoteAgent,
  stackSteps,
} from './agent-errors'
import { RooAgentError } from './roo-agent-error'

/** Exit codes of `env` and of shells for a command they could not run. */
const COMMAND_NOT_RUNNABLE = 126
const COMMAND_NOT_FOUND = 127

const USAGE_LIMIT =
  /usage limit|rate limit|limit reached|hit your .{0,20}limit|(?<!disk )quota (exceeded|reached)|too many requests|out of (credits|usage)|insufficient (credits|balance|quota)|usage credits/i
const SIGNED_OUT =
  /(authentication|authorization|login|sign-?in|credentials?) (is )?required|auth required|not (logged|signed) in|logged out|signed out|(please|must|need to|run) .{0,40}\b(log ?in|sign ?in)\b|unauthenticated/i
/** Codex on an account that may not go on; see `isAccountFailure`. */
const ACCOUNT_REFUSED = /spend (cap|limit)|upgrade to plus/i
const NOT_FOUND = /is not recognized as an internal or external command/i
const SEND_AGAIN = 'send your message again'
/** How acpx's message starts when it goes on to quote the whole command. */
const QUOTES_COMMAND = 'Failed to spawn agent command'

export interface StartFailureContext {
  agentName: string
  /** The folder the user picked for the agent, if any. */
  workingDirectory?: string
  /** What to do once the cause is gone. By default, send the message again. */
  retry?: string
}

/**
 * Says in plain words why an agent did not start.
 *
 * The agent's own output is only read to pick the sentence. It is never
 * repeated, in the chat or in the log: it can hold paths, keys or environment
 * values, and acpx's error quotes the whole command.
 */
export function describeStartFailure(
  error: unknown,
  context: StartFailureContext,
): string {
  const { agentName, retry = SEND_AGAIN } = context
  return (
    knownStartFailure(error, context) ??
    `${agentName} could not start. Check that it works in a terminal, then ${retry}, or pick another agent.`
  )
}

/** The same sentence, or nothing when the error does not say what is wrong. */
export function knownStartFailure(
  error: unknown,
  { agentName, workingDirectory, retry = SEND_AGAIN }: StartFailureContext,
): string | undefined {
  const chain = errorChain(error)
  const text = chain.map(errorText).join('\n')
  const has = (code: string) => chain.some((e) => e.detailCode === code)
  const exited = (code: number) => chain.some((e) => e.exitCode === code)

  // A missing folder fails exactly like a missing program.
  const folder = workingDirectory?.trim()
  const folderProblem = describeFolderProblem(folder && expandHome(folder))
  if (folderProblem) {
    return `${agentName} could not start because its working folder ${folderProblem}. Choose another folder for it, then ${retry}.`
  }
  if (
    has('AGENT_SPAWN_ENOENT') ||
    exited(COMMAND_NOT_FOUND) ||
    NOT_FOUND.test(text)
  ) {
    return `${agentName} was not found on this computer. Install it, or check the command in its settings, then ${retry}.`
  }
  if (exited(COMMAND_NOT_RUNNABLE)) {
    return `${agentName} could not start because its command is not a program that can be run. Check the command in its settings, then ${retry}.`
  }
  if (USAGE_LIMIT.test(text)) {
    return `${agentName} says its usage limit is reached. Try again later, or pick another agent.`
  }
  if (has('AUTH_REQUIRED') || SIGNED_OUT.test(text)) {
    return signedOutMessage(agentName, retry)
  }
  if (has('AGENT_STARTUP_FAILED') || has('AGENT_DISCONNECTED')) {
    return `${agentName} closed while it was starting. Check that it works in a terminal, then ${retry}.`
  }
  return undefined
}

function describeFolderProblem(folder: string | undefined): string | undefined {
  if (!folder) return undefined
  if (!existsSync(folder)) return 'does not exist'
  return statSync(folder).isDirectory() ? undefined : 'is a file, not a folder'
}

/**
 * The log fields for an error from a call to an agent.
 *
 * Its message can be the agent's own words or quote its command, and nothing
 * in the error says so for certain. So only Roo's own errors keep theirs; of
 * any other the log gets a sentence, what kind of error it was and its codes.
 * Pass `starting` when the agent was being started.
 */
export function agentErrorLog(
  error: unknown,
  context: StartFailureContext = { agentName: 'The agent' },
  starting = isStartFailure(error),
): Record<string, unknown> {
  if (isOwnError(error)) return { error: error.message }
  return withoutWords(
    error,
    starting
      ? describeStartFailure(error, context)
      : `${context.agentName} failed. Its own words are left out of the log.`,
  )
}

/**
 * The log fields where errors of an agent and of anything else arrive.
 *
 * Roo's own errors keep their words and their stack. An agent's are known by
 * the mark they got where they came in. Those a library lost on the way are
 * known by the library's kinds of errors, and copies of their text by the text.
 */
export function anyErrorLog(error: unknown): Record<string, unknown> {
  if (isOwnError(error) || isMarked(error) || isLibraryError(error)) {
    return agentErrorLog(error)
  }
  if (!(error instanceof Error)) {
    return withoutWords(
      error,
      'An error of no known kind. Its words are left out of the log.',
    )
  }
  if (mayQuoteAgent(error)) {
    return withoutWords(
      error,
      'An error that may quote an agent. Its words are left out of the log.',
    )
  }
  if (error instanceof SyntaxError) {
    // It goes on to quote what could not be read, which can be anything.
    return withoutWords(error, error.message.split(/ ?["'`]/)[0])
  }
  return { error: error.message, stack: error.stack }
}

/** The log fields that say what an error was without its message. */
function withoutWords(
  error: unknown,
  sentence: string,
): Record<string, unknown> {
  const chain = errorChain(error)
  const kind = chain.find((e) => e instanceof Error) as Error | undefined
  return {
    error: sentence,
    kind: safeWord(kind?.name),
    code:
      safeWord(chain.find((e) => e.detailCode)?.detailCode) ??
      chain.find(isAgentReply)?.code ??
      // Why the system refused to start it, such as EACCES.
      safeWord(chain.findLast((e) => typeof e.code === 'string')?.code),
    exitCode: chain.find((e) => typeof e.exitCode === 'number')?.exitCode,
    at: stackPlaces(kind),
  }
}

/**
 * Whether the agent answered that it needs a sign-in. This goes by the code
 * only: the words of a running turn can be about any other account.
 */
export function isSignedOut(error: unknown): boolean {
  return errorChain(error).some((e) => e.detailCode === 'AUTH_REQUIRED')
}

export function signedOutMessage(
  agentName: string,
  retry = SEND_AGAIN,
): string {
  return `${agentName} is signed out. Sign in to it in a terminal, then ${retry}.`
}

/** A script, or Roo's own program once it is built into one file. */
const SOURCE_FILE = /\.[cm]?[jt]sx?$|^(\/\$bunfs|[A-Z]:[\\/]~BUN)[\\/]/

/** The file, line and column of each step of an error's stack. */
function stackPlaces(error: Error | undefined): string[] | undefined {
  const steps = error && stackSteps(error)
  return steps?.split('\n').flatMap((step) => {
    const place = /^ {4}at (?:.*\()?(.+?)(:\d+:\d+)\)?$/.exec(step)
    if (!place || !SOURCE_FILE.test(place[1])) return []
    return [basename(place[1].replaceAll('\\', '/')) + place[2]]
  })
}

/** Whether a library that talks to agents made the error or its cause. */
function isLibraryError(error: unknown): boolean {
  return (
    isStartFailure(error) ||
    errorChain(error).some(
      (e) =>
        isAgentReply(e) ||
        'detailCode' in e ||
        'acp' in e ||
        (e instanceof Error && /^(Acp|RequestError$)/.test(e.name)),
    )
  )
}

/** Whether Roo or the platform wrote the error's message. */
function isOwnError(error: unknown): error is Error {
  return error instanceof DOMException || error instanceof RooAgentError
}

/** A name such as ENOENT. An agent can send any text as its error code. */
function safeWord(value: unknown): string | undefined {
  return typeof value === 'string' && /^[A-Za-z_]{1,40}$/.test(value)
    ? value
    : undefined
}

/** Whether the agent had to be started and could not be. */
export function isStartFailure(error: unknown): boolean {
  return errorChain(error).some(
    ({ detailCode, message }) =>
      detailCode === 'AGENT_STARTUP_FAILED' ||
      detailCode === 'AGENT_SPAWN_ENOENT' ||
      String(message).startsWith(QUOTES_COMMAND),
  )
}

/** Whether the agent failed because of the account it runs on. */
export function isAccountFailure(error: unknown): boolean {
  const chain = errorChain(error)
  const text = chain.map(errorText).join('\n')
  return (
    chain.some((e) => e.detailCode === 'AUTH_REQUIRED') ||
    [USAGE_LIMIT, SIGNED_OUT, ACCOUNT_REFUSED].some((said) => said.test(text))
  )
}

/** An error the agent answered with. Only JSON-RPC and aborts number theirs. */
function isAgentReply(error: ErrorPart): boolean {
  return typeof error.code === 'number' && !(error instanceof DOMException)
}

/** What the agent said. Its command can hold any words, so that is left out. */
function errorText({ message, data, acp }: ErrorPart): string {
  if (String(message).startsWith(QUOTES_COMMAND)) return ''
  const words = withoutRequest(String(message))
  try {
    const more = [data, acp].map((value) =>
      JSON.stringify(value, (_key, part) =>
        typeof part === 'string' ? withoutRequest(part) : part,
      ),
    )
    return [words, ...more].join('\n')
  } catch {
    return words
  }
}

/** Longer than anything an agent says about itself. */
const REQUEST_CHARS = 1_000

/**
 * An agent may repeat the whole request it could not read. That holds Roo's
 * instructions, which speak of signing in, and rules with "Authorization".
 */
function withoutRequest(text: string): string {
  return text.length > REQUEST_CHARS ? (text.split('{')[0] ?? '') : text
}

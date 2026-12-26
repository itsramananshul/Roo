/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { existsSync, statSync } from 'node:fs'
import { expandHome } from '../../expand-home'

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

interface StartError {
  message?: unknown
  detailCode?: unknown
  code?: unknown
  exitCode?: unknown
  data?: unknown
  acp?: unknown
  cause?: unknown
}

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
 * The log fields for an error from a call that may have started the agent.
 * Text that came from the agent or quotes its command is replaced by a
 * sentence and the codes; an error of Roo's own keeps its message. Pass
 * `context` when the agent was being started.
 */
export function agentErrorLog(
  error: unknown,
  context?: StartFailureContext,
): Record<string, unknown> {
  const chain = errorChain(error)
  if (!isStartFailure(error) && !chain.some(isAgentReply)) {
    return { error: error instanceof Error ? error.message : String(error) }
  }
  return {
    error:
      context || isStartFailure(error)
        ? describeStartFailure(error, context ?? { agentName: 'The agent' })
        : 'The agent answered with an error.',
    code:
      chain.find((e) => e.detailCode)?.detailCode ??
      chain.find(isAgentReply)?.code ??
      // Why the system refused to start it, such as EACCES.
      chain.findLast((e) => typeof e.code === 'string')?.code,
    exitCode: chain.find((e) => e.exitCode !== undefined)?.exitCode,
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
function isAgentReply(error: StartError): boolean {
  return typeof error.code === 'number' && !(error instanceof DOMException)
}

export function errorChain(error: unknown): StartError[] {
  const chain: StartError[] = []
  let current = error
  while (current && typeof current === 'object' && chain.length < 5) {
    chain.push(current as StartError)
    current = (current as StartError).cause
  }
  return chain
}

/** What the agent said. Its command can hold any words, so that is left out. */
function errorText({ message, data, acp }: StartError): string {
  if (String(message).startsWith(QUOTES_COMMAND)) return ''
  try {
    return [message, JSON.stringify(data), JSON.stringify(acp)].join('\n')
  } catch {
    return String(message)
  }
}

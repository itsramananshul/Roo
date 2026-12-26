/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { writeSync } from 'node:fs'
import { format } from 'node:util'
import { logger } from './logger'

/*
 * The launchers append everything the server prints to logs/server.log. The
 * libraries that talk to an agent print whatever they cannot read of it, and
 * that can hold keys. So once agents may run, only a library's fixed words
 * reach the output. Roo itself uses `logger` or `printError`.
 */

/** How acpx and both versions of the agent protocol library begin. */
const KNOWN_TEXTS = [
  'Failed to parse JSON message:',
  'Invalid message',
  'Got response to unknown request',
  'Error handling request',
  'Error handling notification',
  'Unexpected error during message processing:',
  'ACP connection router stopped unexpectedly:',
] as const

const ERROR_METHODS = ['error', 'warn', 'trace', 'assert'] as const
const OTHER_METHODS = [
  'log',
  'info',
  'debug',
  'dir',
  'dirxml',
  'table',
  'group',
  'groupCollapsed',
] as const

/** Set by the logger when its own file cannot be written. */
const LOGGER_PREFIX = '[logger] '

let guarded = false

/**
 * Replaces the output of libraries by the fixed words it starts with. The
 * libraries in use today print to the error output only; the rest is covered
 * in the released app, and left alone elsewhere so console.log can be used.
 */
export function guardOutput(
  everything = process.env.NODE_ENV === 'production',
): void {
  if (guarded) return
  guarded = true

  const methods = everything
    ? [...ERROR_METHODS, ...OTHER_METHODS]
    : ERROR_METHODS
  for (const method of methods) {
    console[method] = (...args: unknown[]) => {
      if (method === 'assert' && args[0]) return
      report(
        `console.${method}`,
        KNOWN_TEXTS.find((text) => text === args[0]),
      )
    }
  }

  const write = process.stderr.write.bind(process.stderr) as (
    ...args: unknown[]
  ) => boolean
  process.stderr.write = (...args: unknown[]) => {
    const text = typeof args[0] === 'string' ? args[0] : ''
    if (text.startsWith(LOGGER_PREFIX)) return write(...args)
    report('stderr', text.startsWith('[acpx] ') ? '[acpx]' : undefined)
    const done = args.at(-1)
    if (typeof done === 'function') done()
    return true
  }
}

function report(from: string, text: string | undefined): void {
  logger.warn('Left out what a library printed', { from, text })
}

/**
 * Prints an error of Roo's own, such as why the server cannot start. Written
 * at once: the process often exits right after.
 */
export function printError(...args: unknown[]): void {
  try {
    writeSync(2, `${format(...args)}\n`)
  } catch {
    // Nobody reads the error output.
  }
}

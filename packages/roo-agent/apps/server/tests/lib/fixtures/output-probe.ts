/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

/** Prints in one of the ways the server can, once agents may be running. */

import { logger as browserLogger } from '../../../../../packages/browser-core/src/logger'
import { guardOutput } from '../../../src/lib/output-guard'
import { Application } from '../../../src/main'

guardOutput()
const key = 'fake-key-0123456789'
switch (process.argv[2]) {
  case 'library':
    for (const method of [
      'log',
      'info',
      'debug',
      'warn',
      'error',
      'trace',
      'dir',
      'table',
    ] as const) {
      console[method](`${method} ${key}`)
      console[method]({ key })
    }
    console.assert(false, key)
    console.error('Failed to parse JSON message:', key, new Error(key))
    process.stderr.write(`[acpx] warning: ${key}\n`)
    process.stderr.write(Buffer.from(key))
    break
  case 'server does not start':
    ;(
      new Application({} as never) as unknown as {
        handleStartupError(name: string, port: number, error: unknown): never
      }
    ).handleStartupError('HTTP server', 9216, new Error('no free socket'))
    break
  case 'crash':
    setTimeout(() => {
      throw new Error('the crash')
    })
    break
  case 'browser log':
    browserLogger.warn('CDP keepalive failed', { attempt: 2 })
    break
}

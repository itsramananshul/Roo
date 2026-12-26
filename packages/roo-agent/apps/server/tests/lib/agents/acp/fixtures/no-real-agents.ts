/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { afterAll, beforeAll } from 'bun:test'

/**
 * Names Claude Code and Codex for the tests of a file, so Roo does not look
 * for the user's own and start them to read their version.
 */
export function useNoRealAgents(): void {
  const names = ['CLAUDE_CODE_EXECUTABLE', 'CODEX_PATH'] as const
  const saved = names.map((name) => [name, process.env[name]] as const)
  beforeAll(() => {
    for (const name of names) process.env[name] = '/no-real-agent'
  })
  afterAll(() => {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  })
}

/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * An agent started ahead of the first message can fail like any other start,
 * and what it printed or was started with must not reach the log.
 */

import { afterEach, describe, expect, it, spyOn } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createChatRoutes } from '../../../src/api/routes/chat'
import { AcpAgentRuntime } from '../../../src/lib/agents/acp/acp-agent-runtime'
import { DbAcpAgentStore } from '../../../src/lib/agents/storage/acp-agent-store'
import { closeDb, initializeDb } from '../../../src/lib/db'
import { logger } from '../../../src/lib/logger'

const FAKE_KEY = 'fake-key-0123456789'
let dir: string | undefined

afterEach(() => {
  closeDb()
  if (dir) rmSync(dir, { recursive: true, force: true })
  dir = undefined
})

/** Warms a custom agent through the real route; returns all that was logged. */
async function warmLog(agent: {
  command: string
  workingDirectory?: string
}): Promise<string> {
  dir = mkdtempSync(join(tmpdir(), 'roo-warm-log-'))
  initializeDb({ dbPath: join(dir, 'roo.sqlite') })
  const { id } = await new DbAcpAgentStore().create({
    name: 'My Agent',
    type: 'custom',
    customConfig: { command: agent.command, env: { MY_KEY: FAKE_KEY } },
    workingDirectory: agent.workingDirectory ?? dir,
  })
  const app = createChatRoutes({
    browser: {} as never,
    browserMcp: { createLease: () => ({ token: 'lease' }) } as never,
    serverPort: 1,
    acpRuntime: new AcpAgentRuntime({
      serverPort: 1,
      rooDir: dir,
      stateDir: join(dir, 'state'),
    }),
  })
  const lines: string[] = []
  const spies = (['debug', 'info', 'warn', 'error'] as const).map((level) =>
    spyOn(logger, level).mockImplementation((...entry: unknown[]) => {
      lines.push(JSON.stringify(entry))
    }),
  )
  try {
    const response = await app.request(
      `http://localhost/${crypto.randomUUID()}/warm`,
      {
        method: 'POST',
        headers: {
          Host: 'localhost',
          Origin: 'chrome-extension://assistant',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ target: { type: 'custom', agentId: id } }),
      },
      { server: { requestIP: () => ({ address: '127.0.0.1' }) } } as never,
    )
    expect(await response.json()).toEqual({ warmed: false })
  } finally {
    for (const spy of spies) spy.mockRestore()
  }
  return lines.join('\n')
}

describe.skipIf(process.platform === 'win32')('a failed warm-up', () => {
  it.each([
    [
      'the agent printed',
      { command: '/bin/sh -c "echo bad key $MY_KEY >&2; exit 3"' },
      'AGENT_STARTUP_FAILED',
    ],
    [
      'is in its command',
      {
        command: `my-agent --api-key ${FAKE_KEY}`,
        workingDirectory: '/no/such/folder',
      },
      'AGENT_SPAWN_ENOENT',
    ],
  ])('does not log a key that %s', async (_, agent, code) => {
    const log = await warmLog(agent)
    expect(log).toContain('ACP warm failed')
    expect(log).toContain(code)
    expect(log).not.toContain(FAKE_KEY)
  })
})

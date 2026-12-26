/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { describe, expect, it } from 'bun:test'
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/** Whether the process that wrote `pid` still runs after the quit. */
async function survivesQuit(tool: string, command: string): Promise<boolean> {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'roo-quit-')))
  try {
    const server = Bun.spawn(
      [
        process.execPath,
        join(import.meta.dir, 'fixtures/quit-command-probe.ts'),
        dir,
        tool,
        command,
      ],
      {
        env: {
          ...process.env,
          ROO_DIR: dir,
          NODE_ENV: 'test',
          SHELL: '/bin/sh',
        },
        cwd: dir,
        stdout: 'ignore',
        stderr: 'ignore',
      },
    )
    await server.exited
    await Bun.sleep(200)
    const pid = Number(readFileSync(join(dir, 'pid'), 'utf8'))
    expect(pid).toBeGreaterThan(1)
    try {
      process.kill(pid, 'SIGKILL')
      return true
    } catch {
      return false
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

const LOOP = 'echo $$ > pid; for i in $(seq 60); do sleep 1; done'

describe.skipIf(process.platform === 'win32')('quitting Roo', () => {
  for (const tool of ['filesystem_bash', 'sandbox_exec', 'code_check']) {
    it(`ends a running ${tool} command`, async () => {
      expect(await survivesQuit(tool, LOOP)).toBe(false)
    }, 30_000)
  }

  it('ends a command that ignores SIGTERM', async () => {
    expect(await survivesQuit('filesystem_bash', `trap '' TERM; ${LOOP}`)).toBe(
      false,
    )
  }, 30_000)

  it('ends what a command runs in a process group of its own', async () => {
    const command = 'set -m; sleep 60 & echo $! > pid; wait'
    expect(await survivesQuit('filesystem_bash', command)).toBe(false)
  }, 30_000)

  it('leaves running what a finished command started in the background', async () => {
    const command = 'sleep 60 & echo $! > pid'
    expect(await survivesQuit('background', command)).toBe(true)
  }, 30_000)
})

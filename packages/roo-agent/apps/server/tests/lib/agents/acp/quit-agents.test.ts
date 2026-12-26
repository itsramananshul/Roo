/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { describe, expect, it } from 'bun:test'
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { endAllAgentProcesses } from '../../../../src/lib/agents/acp/acp-agent-runtime'

/** Pids of the agent and its child that are still running after the quit. */
async function survivorsOfQuit(ignore = ''): Promise<number> {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'roo-quit-')))
  try {
    const server = Bun.spawn(
      [
        process.execPath,
        join(import.meta.dir, 'fixtures/quit-probe.ts'),
        dir,
        ignore,
      ],
      {
        env: { ...process.env, ROO_DIR: dir, NODE_ENV: 'test' },
        stdout: 'ignore',
        stderr: 'ignore',
      },
    )
    await server.exited
    await Bun.sleep(200)
    const pids = readFileSync(join(dir, 'pids'), 'utf8').split(' ').map(Number)
    expect(pids).toHaveLength(2)
    const alive = pids.filter((pid) => {
      try {
        process.kill(pid, 0)
        return true
      } catch {
        return false
      }
    })
    for (const pid of alive) process.kill(pid, 'SIGKILL')
    return alive.length
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

describe.skipIf(process.platform === 'win32')('quitting Roo', () => {
  it('ends an agent that ignores its input closing, and its child', async () => {
    expect(await survivorsOfQuit()).toBe(0)
  }, 30_000)

  it('ends an agent that ignores SIGTERM too', async () => {
    expect(await survivorsOfQuit('term')).toBe(0)
  }, 30_000)
})

describe('endAllAgentProcesses', () => {
  it('ends every process tree with one taskkill on Windows', () => {
    const calls: unknown[] = []
    endAllAgentProcesses([11, 22], 'win32', (command, args) => {
      calls.push([command, args])
      return { status: 0 }
    })
    expect(calls).toEqual([
      ['taskkill', ['/T', '/F', '/PID', '11', '/PID', '22']],
    ])
  })
})

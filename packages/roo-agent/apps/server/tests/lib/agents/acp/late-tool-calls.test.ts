/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

/**
 * An agent that is slow to obey a cancel must not go on using the browser for
 * the old task once the next message has been sent (see
 * fixtures/late-tools-probe.ts).
 */

import { describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const probeScript = join(import.meta.dir, 'fixtures', 'late-tools-probe.ts')

async function probe(plan: 'stop' | 'steer'): Promise<unknown> {
  const dir = mkdtempSync(join(tmpdir(), 'roo-late-tools-'))
  try {
    const child = Bun.spawn([process.execPath, probeScript, plan], {
      stdout: 'pipe',
      stderr: 'pipe',
      env: { ...process.env, ROO_DIR: dir },
    })
    const killer = setTimeout(() => child.kill('SIGKILL'), 45_000)
    const [stdout, stderr] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ])
    clearTimeout(killer)
    await child.exited
    // The server logger also writes JSON lines to stdout.
    const line = stdout
      .trim()
      .split('\n')
      .findLast((entry) => entry.startsWith('{"lateTools"'))
    if (!line) throw new Error(`probe printed nothing: ${stderr.slice(-2000)}`)
    return JSON.parse(line).lateTools
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

describe('Tool calls of a cancelled agent turn', () => {
  it('stay refused after Stop while the old agent still runs', async () => {
    expect(await probe('stop')).toEqual({
      firstTurn: 'ran',
      afterStop: 'refused',
      whileOldAgentLives: ['refused'],
      nextTurn: 'ran',
      tabsOpened: 2,
    })
  }, 60_000)

  it('are refused after "Interrupt and send now" while the old agent still runs', async () => {
    expect(await probe('steer')).toEqual({
      firstTurn: 'ran',
      whileOldAgentLives: ['refused'],
      nextTurn: 'ran',
      tabsOpened: 2,
    })
  }, 60_000)
})

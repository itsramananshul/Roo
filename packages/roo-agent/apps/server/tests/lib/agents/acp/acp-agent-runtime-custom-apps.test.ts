/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

/**
 * Codex's adapter refuses the whole session when one app is announced as SSE.
 * This runs the real runtime against a fake agent process that does the same
 * (see fixtures/acp-runtime-probe.ts).
 */

import { expect, it } from 'bun:test'
import { join } from 'node:path'

const probeScript = join(import.meta.dir, 'fixtures', 'acp-runtime-probe.ts')

it('an offline and an SSE-only app do not stop or restart the agent', async () => {
  const child = Bun.spawn(
    [process.execPath, probeScript, 'reply', 'custom-apps'],
    { stdout: 'pipe', stderr: 'pipe' },
  )
  const killer = setTimeout(() => child.kill('SIGKILL'), 45_000)
  const [stdout, stderr] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ])
  clearTimeout(killer)
  await child.exited
  const line = stdout
    .trim()
    .split('\n')
    .findLast((entry) => entry.startsWith('{"turns"'))
  if (!line) throw new Error(`probe printed nothing: ${stderr.slice(-2000)}`)
  const { turns, launches } = JSON.parse(line) as {
    turns: Array<{ chunks: string[] }>
    launches: number
  }
  expect(turns[0]?.chunks).toContain('text:turn 1: done')
  expect(turns[1]?.chunks).toContain('text:turn 2: done')
  // An app that comes online must not cost the chat its agent process.
  expect(launches).toBe(1)
}, 60_000)

/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { expect, it } from 'bun:test'
import { join } from 'node:path'

it('gives the agent the earlier chat after a message stopped before it was sent', async () => {
  const child = Bun.spawn(
    [
      process.execPath,
      join(import.meta.dir, 'fixtures', 'unsent-prompt-probe.ts'),
    ],
    { stdout: 'pipe', stderr: 'pipe' },
  )
  const killer = setTimeout(() => child.kill('SIGKILL'), 45_000)
  const [stdout, stderr] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ])
  clearTimeout(killer)
  // The server logger also writes JSON lines to stdout.
  const line = stdout
    .split('\n')
    .findLast((entry) => entry.startsWith('{"stopped"'))
  if (!line) throw new Error(`probe printed nothing: ${stderr.slice(-2000)}`)
  const { stopped, prompts } = JSON.parse(line) as {
    stopped: string[]
    prompts: string[]
  }

  // Before the fix the agent was given the second message alone.
  expect(stopped).toEqual(['start', 'abort'])
  expect(prompts).toHaveLength(1)
  expect(prompts[0]).toContain('User: My dog is called Biscuit.')
  expect(prompts[0]).toContain('Assistant: Nice name.')
  expect(prompts[0]).toContain('What is my dog called?')
}, 60_000)

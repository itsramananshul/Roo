/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Starting an agent first runs two programs of the user's: the login shell,
 * for its PATH, and the agent's own CLI, for its version. Either can hang.
 */

import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildAcpAgentPolicy } from '../../../../src/lib/agents/acp/acp-agent-policy'
import type { AcpAgentDefinition } from '../../../../src/lib/agents/agent-types'
import { resetInstalledCliCache } from '../../../../src/lib/agents/host-acp/installed-cli'
import {
  resetLoginShellPathCache,
  resolveLoginShellPath,
} from '../../../../src/lib/agents/host-acp/resolve-login-path'

const MINUTE = 60_000
const saved = { ...process.env }
let root: string
let restoreClock = () => {}

function script(path: string, body: string): string {
  mkdirSync(join(path, '..'), { recursive: true })
  writeFileSync(path, `#!/bin/sh\n${body}\n`, { mode: 0o755 })
  return path
}

function setClock(offset: number): void {
  restoreClock()
  const start = Date.now()
  const real = performance.now()
  const clock = spyOn(Date, 'now').mockImplementation(
    () => start + offset + (performance.now() - real),
  )
  restoreClock = () => clock.mockRestore()
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'roo-slow-'))
  resetInstalledCliCache()
  resetLoginShellPathCache()
  // Only the folders of this test, so no CLI of the machine is ever run.
  process.env.PATH = `${join(root, 'bin')}:/usr/bin:/bin`
  process.env.SHELL = script(
    join(root, 'shell'),
    `printf '__ROO_PATH__%s__ROO_PATH__' '${join(root, 'bin')}:/usr/bin:/bin'`,
  )
})

afterEach(() => {
  restoreClock()
  restoreClock = () => {}
  process.env.PATH = saved.PATH
  process.env.SHELL = saved.SHELL
  resetInstalledCliCache()
  resetLoginShellPathCache()
  rmSync(root, { recursive: true, force: true })
})

function launchCommand(): Promise<string> {
  return buildAcpAgentPolicy({
    agent: {
      id: 'agent-1',
      type: 'codex',
      name: 'Codex',
      createdAt: 1,
      updatedAt: 1,
    } as unknown as AcpAgentDefinition,
    conversationId: crypto.randomUUID(),
    serverPort: 9100,
    browserToolLeaseToken: 'lease',
    readOnly: false,
    rooDir: root,
  } as Parameters<typeof buildAcpAgentPolicy>[0]).then((policy) =>
    JSON.stringify(policy.agentRegistryOverrides),
  )
}

/** The longest time nothing else in the server could run during `work`. */
async function longestFreeze(work: Promise<unknown>): Promise<number> {
  let longest = 0
  let last = performance.now()
  const timer = setInterval(() => {
    longest = Math.max(longest, performance.now() - last)
    last = performance.now()
  }, 10)
  await work
  clearInterval(timer)
  return Math.max(longest, performance.now() - last)
}

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

const runs = (name: string) =>
  existsSync(join(root, name))
    ? readFileSync(join(root, name), 'utf8').trim().split('\n').length
    : 0

describe.skipIf(process.platform === 'win32')('a program that hangs', () => {
  it('does not freeze the server when it is the agent CLI', async () => {
    script(
      join(root, 'bin', 'codex'),
      `sleep 30 & echo $! > '${root}/sleep'; wait`,
    )
    expect(
      await longestFreeze(Promise.resolve().then(launchCommand)),
    ).toBeLessThan(1_000)
    // Nothing it started is left behind. A killed process takes a few
    // milliseconds to go; this one would otherwise stay for 30 seconds.
    const left = Number(readFileSync(join(root, 'sleep'), 'utf8'))
    for (let i = 0; i < 100 && isRunning(left); i++) await Bun.sleep(20)
    expect(isRunning(left)).toBe(false)
  }, 20_000)

  it('does not freeze the server when it is the login shell', async () => {
    process.env.SHELL = script(join(root, 'stuck-shell'), 'sleep 30')
    expect(
      await longestFreeze(Promise.resolve().then(launchCommand)),
    ).toBeLessThan(1_000)
  }, 20_000)
})

describe.skipIf(process.platform === 'win32')('a program that fails', () => {
  it('is asked again after a wait that grows with each failure', async () => {
    const cli = join(root, 'bin', 'codex')
    script(
      cli,
      `echo run >> '${root}/runs'; [ -e '${root}/works' ] || exit 1; echo 'codex-cli 9.0.0'`,
    )
    expect(await launchCommand()).not.toContain(cli)
    await launchCommand()
    expect(runs('runs')).toBe(1)
    setClock(1.1 * MINUTE)
    await launchCommand()
    expect(runs('runs')).toBe(2)
    setClock(2.6 * MINUTE)
    await launchCommand()
    expect(runs('runs')).toBe(2)
    writeFileSync(join(root, 'works'), '')
    setClock(3.3 * MINUTE)
    expect(await launchCommand()).toContain(cli)
    expect(runs('runs')).toBe(3)
  })

  it('does not lose the login PATH until Roo restarts', async () => {
    const good = process.env.SHELL as string
    process.env.SHELL = script(join(root, 'broken-shell'), 'exit 1')
    await launchCommand()
    expect(resolveLoginShellPath()).toBeUndefined()
    process.env.SHELL = good
    setClock(1.1 * MINUTE)
    await launchCommand()
    expect(resolveLoginShellPath()).toBe(`${join(root, 'bin')}:/usr/bin:/bin`)
  })
})

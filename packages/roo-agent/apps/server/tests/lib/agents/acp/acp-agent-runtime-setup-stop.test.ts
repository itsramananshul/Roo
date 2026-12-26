/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

/**
 * Stop while the agent CLI is still starting.
 *
 * A CLI can hang at start-up (a login prompt, an ACP handshake it never
 * answers), and acpx sets no deadline on it. Before this fix the turn's setup
 * ignored Stop and kept the conversation marked busy, so every later message
 * was refused with "An ACP turn is already running" for as long as the CLI
 * hung. Now Stop ends the setup at once, the busy mark goes with it, and a
 * process that finishes starting after it was abandoned is closed.
 */

import { afterEach, describe, expect, it } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AcpxProvider, AcpxProviderSettings } from '@roo/acpx-ai-provider'
import type { UIMessage } from 'ai'
import {
  AcpAgentPreparationError,
  AcpAgentRuntime,
  AcpAgentSessionBusyError,
} from '../../../../src/lib/agents/acp/acp-agent-runtime'
import type { AcpAgentDefinition } from '../../../../src/lib/agents/agent-types'

const directories: string[] = []

afterEach(async () => {
  await Promise.all(
    directories
      .splice(0)
      .map((path) => rm(path, { recursive: true, force: true })),
  )
})

const agent: AcpAgentDefinition = {
  id: 'claude-agent',
  name: 'Claude Code',
  type: 'claude',
  createdAt: 1,
  updatedAt: 1,
}

const message: UIMessage = {
  id: 'u1',
  role: 'user',
  parts: [{ type: 'text', text: 'hello' }],
}

/** A provider whose start-up never finishes until `finish()` is called. */
function hangingProviders() {
  const closed: string[] = []
  const finishers: Array<() => void> = []
  let reportStarted: () => void = () => {}
  const firstStart = new Promise<void>((resolve) => {
    reportStarted = resolve
  })
  const lifecycles: Array<AcpxProviderSettings['processLifecycle']> = []
  const create = (settings: AcpxProviderSettings) => {
    lifecycles.push(settings.processLifecycle)
    return {
      prepare: () =>
        new Promise<void>((resolve) => {
          finishers.push(resolve)
          reportStarted()
        }),
      close: async (reason: string) => {
        closed.push(reason)
      },
      runtime: {},
    } as unknown as AcpxProvider
  }
  return {
    create,
    closed,
    lifecycles,
    /** Settles once the first CLI is starting. */
    started: () => firstStart,
    finishAll: () => {
      for (const finish of finishers.splice(0)) finish()
    },
  }
}

/** Fails instead of hanging when `promise` does not settle in time. */
function within<T>(promise: Promise<T>, ms = 3_000): Promise<T> {
  return Promise.race([
    promise,
    new Promise<T>((_, reject) =>
      setTimeout(() => reject(new Error(`still pending after ${ms} ms`)), ms),
    ),
  ])
}

async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), 'roo-acp-setup-stop-'))
  directories.push(dir)
  const providers = hangingProviders()
  const runtime = new AcpAgentRuntime({
    serverPort: 9100,
    rooDir: dir,
    stateDir: join(dir, 'state'),
    createProvider: providers.create,
  })
  return { runtime, providers }
}

describe('AcpAgentRuntime setup and Stop', () => {
  it('Stop ends a turn whose CLI never finishes starting, and frees the conversation', async () => {
    const { runtime, providers } = await fixture()
    const stop = new AbortController()
    const first = runtime.stream({
      agent,
      conversationId: 'c1',
      browserToolLeaseToken: 'lease',
      readOnly: false,
      messages: [message],
      abortSignal: stop.signal,
    })
    await within(providers.started())
    stop.abort(new DOMException('Stopped', 'AbortError'))
    const error = await within(
      first.then(
        () => undefined,
        (cause) => cause,
      ),
    )
    expect(error).toBeInstanceOf(DOMException)
    expect(error).not.toBeInstanceOf(AcpAgentPreparationError)

    // The next message is not refused as busy; it starts its own setup.
    const next = new AbortController()
    const second = runtime.stream({
      agent,
      conversationId: 'c1',
      browserToolLeaseToken: 'lease',
      readOnly: false,
      messages: [message],
      abortSignal: next.signal,
    })
    const outcome = await Promise.race([
      second.then(
        () => 'started',
        (cause) => cause,
      ),
      new Promise((resolve) => setTimeout(() => resolve('setting up'), 100)),
    ])
    expect(outcome).not.toBeInstanceOf(AcpAgentSessionBusyError)
    expect(outcome).toBe('setting up')

    // The abandoned process finishes starting late: it is closed, not kept.
    providers.finishAll()
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(providers.closed).toContain('abandoned')
    next.abort()
    await second.catch(() => undefined)
  })

  it('Stop while waiting on a hung warm-up abandons it', async () => {
    const { runtime, providers } = await fixture()
    const warm = runtime.warm({
      agent,
      conversationId: 'c2',
      browserToolLeaseToken: 'lease',
      readOnly: false,
    })
    warm.catch(() => undefined)
    await within(providers.started())
    const stop = new AbortController()
    const turn = runtime.stream({
      agent,
      conversationId: 'c2',
      browserToolLeaseToken: 'lease',
      readOnly: false,
      messages: [message],
      abortSignal: stop.signal,
    })
    setTimeout(() => stop.abort(), 50)
    await expect(within(turn)).rejects.toBeDefined()
    providers.finishAll()
    await expect(within(warm)).rejects.toMatchObject({ name: 'AbortError' })
    expect(providers.closed).toContain('abandoned')
  })

  it('closing a conversation ends an agent that is still starting for it', async () => {
    const { runtime, providers } = await fixture()
    const warm = runtime.warm({
      agent,
      conversationId: 'c3',
      browserToolLeaseToken: 'lease',
      readOnly: false,
    })
    warm.catch(() => undefined)
    await within(providers.started())

    await expect(
      runtime.close(agent.id, 'c3', { discardPersistentState: true }),
    ).resolves.toBe(true)
    await expect(within(warm)).rejects.toMatchObject({ name: 'AbortError' })
    expect(providers.closed).toEqual(['abandoned'])

    // Its process may only be started now; nothing else would end it.
    const late = Bun.spawn([process.execPath, '-e', 'setInterval(() => {}, 9)'])
    try {
      providers.lifecycles[0]?.onSpawned?.({ pid: late.pid } as never)
      await within(late.exited)
    } finally {
      late.kill('SIGKILL')
    }
  })
})

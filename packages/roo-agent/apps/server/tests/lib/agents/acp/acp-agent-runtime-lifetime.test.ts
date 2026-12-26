/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

/**
 * Process lifetime and model selection for ACP sessions.
 *
 * There is no idle deadline (the owner forbids timeouts), so live agent
 * processes are bounded by count instead: the least recently used idle ones
 * are closed and resume on their next message. Separately, a model chosen for
 * the conversation must reach the CLI through acpx's `setModel`, and a refused
 * switch must fail the turn rather than run on the CLI's default.
 */

import { afterEach, describe, expect, it } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  type AcpxProviderSettings,
  createAcpxProvider,
} from '@roo/acpx-ai-provider'
import type {
  AcpRuntime,
  AcpRuntimeEnsureInput,
  AcpRuntimeHandle,
  AcpRuntimeStatus,
  AcpRuntimeTurn,
  AcpRuntimeTurnInput,
} from 'acpx/runtime'
import { createFileSessionStore } from 'acpx/runtime'
import type { UIMessage, UIMessageChunk } from 'ai'
import {
  AcpAgentPreparationError,
  AcpAgentRuntime,
} from '../../../../src/lib/agents/acp/acp-agent-runtime'
import type { AcpAgentDefinition } from '../../../../src/lib/agents/agent-types'

const LEASE = 'lifetime-test-lease'
const temporaryDirectories: string[] = []

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((path) => rm(path, { recursive: true, force: true })),
  )
})

/** One fake ACP runtime shared by every session, recording what reaches it. */
class FakeAcpRuntime implements AcpRuntime {
  readonly ensured: string[] = []
  readonly closed: Array<{ sessionKey: string; reason: string }> = []
  readonly turns: AcpRuntimeTurnInput[] = []
  readonly setModelCalls: Array<{ sessionKey: string; model: string }> = []
  readonly setConfigOptionCalls: Array<{ key: string; value: string }> = []
  currentModel = 'default-model'
  rejectModels = new Set<string>()

  async ensureSession(input: AcpRuntimeEnsureInput): Promise<AcpRuntimeHandle> {
    this.ensured.push(input.sessionKey)
    return {
      sessionKey: input.sessionKey,
      backend: 'fake',
      runtimeSessionName: input.sessionKey,
      cwd: input.cwd,
    }
  }

  startTurn(input: AcpRuntimeTurnInput): AcpRuntimeTurn {
    this.turns.push(input)
    return {
      requestId: `request-${this.turns.length}`,
      promptStarted: Promise.resolve(),
      events: (async function* () {
        yield {
          type: 'text_delta' as const,
          text: 'ok',
          stream: 'output' as const,
        }
      })(),
      result: Promise.resolve({
        status: 'completed' as const,
        stopReason: 'end_turn',
      }),
      cancel: async () => {},
      closeStream: async () => {},
    }
  }

  async *runTurn(input: AcpRuntimeTurnInput) {
    yield* this.startTurn(input).events
  }

  async getStatus(): Promise<AcpRuntimeStatus> {
    return {
      summary: 'fake',
      models: {
        currentModelId: this.currentModel,
        availableModelIds: ['default-model', 'chosen-model'],
      },
    }
  }

  async setModel(input: {
    handle: AcpRuntimeHandle
    model: string
  }): Promise<void> {
    this.setModelCalls.push({
      sessionKey: input.handle.sessionKey,
      model: input.model,
    })
    if (this.rejectModels.has(input.model)) {
      throw new Error(`model ${input.model} is not available`)
    }
    this.currentModel = input.model
  }

  async setMode(): Promise<void> {}

  async setConfigOption(input: {
    handle: AcpRuntimeHandle
    key: string
    value: string
  }): Promise<void> {
    this.setConfigOptionCalls.push({ key: input.key, value: input.value })
  }

  async cancel(): Promise<void> {}

  async close(input: {
    handle: AcpRuntimeHandle
    reason: string
  }): Promise<void> {
    this.closed.push({
      sessionKey: input.handle.sessionKey,
      reason: input.reason,
    })
  }
}

async function fixture(options: { maxIdleSessions?: number } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'acp-lifetime-'))
  temporaryDirectories.push(root)
  const acp = new FakeAcpRuntime()
  const providers: AcpxProviderSettings[] = []
  const runtime = new AcpAgentRuntime({
    serverPort: 9100,
    rooDir: root,
    resourcesDir: join(root, 'resources'),
    stateDir: join(root, 'state'),
    maxIdleSessions: options.maxIdleSessions,
    createProvider(settings) {
      providers.push(settings)
      return createAcpxProvider({ ...settings, runtime: acp })
    },
  })
  const agent: AcpAgentDefinition = {
    id: 'claude-agent',
    name: 'Claude Code',
    type: 'claude',
    createdAt: 1,
    updatedAt: 1,
  }
  return { acp, agent, providers, runtime, stateDir: join(root, 'state') }
}

function text(id: string, role: UIMessage['role'], body: string): UIMessage {
  return { id, role, parts: [{ type: 'text', text: body }] }
}

async function collect(stream: ReadableStream<UIMessageChunk>) {
  const parts: UIMessageChunk[] = []
  for await (const part of stream) parts.push(part)
  return parts
}

function key(agentId: string, conversationId: string) {
  return `acp:${agentId}:${conversationId}`
}

describe('ACP session lifetime: LRU eviction of idle sessions', () => {
  it('keeps at most six idle agent processes and closes the least recently used', async () => {
    const { acp, agent, runtime } = await fixture()
    for (let i = 1; i <= 8; i++) {
      await collect(
        await runtime.stream({
          agent,
          conversationId: `c${i}`,
          browserToolLeaseToken: LEASE,
          readOnly: false,
          messages: [text(`u${i}`, 'user', `hello ${i}`)],
        }),
      )
    }

    expect(acp.closed).toEqual([
      { sessionKey: key(agent.id, 'c1'), reason: 'evicted' },
      { sessionKey: key(agent.id, 'c2'), reason: 'evicted' },
    ])
  })

  it('starts twenty simultaneous turns without refusing or evicting any', async () => {
    // Many chats at once: there is no cap on busy sessions, so the Nth task
    // never fails to start; only idle ones beyond the limit are closed, and
    // only after their turn ends.
    const { acp, agent, runtime } = await fixture()
    const streams = await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        runtime.stream({
          agent,
          conversationId: `many-${i}`,
          browserToolLeaseToken: LEASE,
          readOnly: false,
          messages: [text(`m${i}`, 'user', `task ${i}`)],
        }),
      ),
    )
    expect(new Set(acp.ensured).size).toBe(20)
    expect(acp.closed).toEqual([])

    const outputs = await Promise.all(streams.map(collect))
    for (const parts of outputs) {
      expect(parts.some((part) => part.type === 'text-delta')).toBe(true)
    }
    expect(acp.closed).toHaveLength(14)
    expect(acp.closed.every((entry) => entry.reason === 'evicted')).toBe(true)
  })

  it('treats a reused session as recently used', async () => {
    const { acp, agent, runtime } = await fixture({ maxIdleSessions: 2 })
    const turn = (conversationId: string, n: number) =>
      runtime.stream({
        agent,
        conversationId,
        browserToolLeaseToken: LEASE,
        readOnly: false,
        messages: [text(`${conversationId}-${n}`, 'user', 'hi')],
      })

    await collect(await turn('a', 1))
    await collect(await turn('b', 1))
    await collect(await turn('a', 2))
    await collect(await turn('c', 1))

    expect(acp.closed).toEqual([
      { sessionKey: key(agent.id, 'b'), reason: 'evicted' },
    ])
  })

  it('never evicts a session whose turn is still running', async () => {
    const { acp, agent, runtime } = await fixture({ maxIdleSessions: 1 })
    const running = await runtime.stream({
      agent,
      conversationId: 'busy',
      browserToolLeaseToken: LEASE,
      readOnly: false,
      messages: [text('busy-1', 'user', 'long task')],
    })

    for (const conversationId of ['x', 'y', 'z']) {
      await collect(
        await runtime.stream({
          agent,
          conversationId,
          browserToolLeaseToken: LEASE,
          readOnly: false,
          messages: [text(`${conversationId}-1`, 'user', 'hi')],
        }),
      )
    }

    expect(acp.closed.map((entry) => entry.sessionKey)).not.toContain(
      key(agent.id, 'busy'),
    )
    expect(acp.closed.map((entry) => entry.sessionKey)).toEqual([
      key(agent.id, 'x'),
      key(agent.id, 'y'),
    ])

    await collect(running)
    // Once its turn ends it becomes idle and the older idle one goes instead.
    expect(acp.closed.map((entry) => entry.sessionKey)).toEqual([
      key(agent.id, 'x'),
      key(agent.id, 'y'),
      key(agent.id, 'busy'),
    ])
  })

  it('resumes an evicted conversation on its next message without losing history', async () => {
    const { acp, agent, providers, runtime } = await fixture({
      maxIdleSessions: 1,
    })
    const first = [text('u1', 'user', 'remember the number 42')]
    await collect(
      await runtime.stream({
        agent,
        conversationId: 'resumable',
        browserToolLeaseToken: LEASE,
        readOnly: false,
        messages: first,
      }),
    )
    await collect(
      await runtime.stream({
        agent,
        conversationId: 'other',
        browserToolLeaseToken: LEASE,
        readOnly: false,
        messages: [text('o1', 'user', 'hi')],
      }),
    )
    expect(acp.closed).toEqual([
      { sessionKey: key(agent.id, 'resumable'), reason: 'evicted' },
    ])

    await collect(
      await runtime.stream({
        agent,
        conversationId: 'resumable',
        browserToolLeaseToken: LEASE,
        readOnly: false,
        messages: [
          ...first,
          text('a1', 'assistant', 'noted'),
          text('u2', 'user', 'what was the number?'),
        ],
      }),
    )

    // A new process for the same persistent session key, so acpx resumes it;
    // with no resumable CLI history the saved transcript seeds it instead.
    expect(providers.map((settings) => settings.sessionKey)).toEqual([
      key(agent.id, 'resumable'),
      key(agent.id, 'other'),
      key(agent.id, 'resumable'),
    ])
    expect(providers[2]?.sessionMode).toBe('persistent')
    const resumedTurn = acp.turns.at(-1)?.text ?? ''
    expect(resumedTurn).toContain('remember the number 42')
    expect(resumedTurn).toContain('what was the number?')
  })
})

describe('ACP session of a scheduled run', () => {
  it('never costs a chat its warm agent, and ends with its own', async () => {
    const { acp, agent, runtime } = await fixture({ maxIdleSessions: 2 })
    const turn = async (conversationId: string, scheduled: boolean) =>
      collect(
        await runtime.stream({
          agent,
          conversationId,
          browserToolLeaseToken: LEASE,
          readOnly: false,
          scheduled,
          messages: [text(`${conversationId}-1`, 'user', 'hi')],
        }),
      )
    await turn('chat-a', false)
    await turn('chat-b', false)

    for (const run of ['run-1', 'run-2', 'run-3']) {
      await turn(run, true)
      await runtime.discard(agent.id, run)
    }

    expect(acp.closed.map((entry) => entry.sessionKey)).toEqual([
      key(agent.id, 'run-1'),
      key(agent.id, 'run-2'),
      key(agent.id, 'run-3'),
    ])
  })
})

describe('ACP model selection', () => {
  it('switches a warmed session to the chosen model through acpx setModel', async () => {
    const { acp, agent, runtime } = await fixture()
    await runtime.warm({
      agent,
      conversationId: 'model-1',
      browserToolLeaseToken: LEASE,
      readOnly: false,
    })
    expect(acp.setModelCalls).toEqual([])

    await collect(
      await runtime.stream({
        agent: { ...agent, modelId: 'chosen-model' },
        conversationId: 'model-1',
        browserToolLeaseToken: LEASE,
        readOnly: false,
        messages: [text('u1', 'user', 'hi')],
      }),
    )

    expect(acp.setModelCalls).toEqual([
      { sessionKey: key(agent.id, 'model-1'), model: 'chosen-model' },
    ])
    expect(acp.setConfigOptionCalls.some((call) => call.key === 'model')).toBe(
      false,
    )
    expect(acp.turns).toHaveLength(1)
  })

  it('fails the turn instead of running on the default when the switch is refused', async () => {
    const { acp, agent, runtime } = await fixture()
    acp.rejectModels.add('chosen-model')

    const attempt = runtime.stream({
      agent: { ...agent, modelId: 'chosen-model' },
      conversationId: 'model-2',
      browserToolLeaseToken: LEASE,
      readOnly: false,
      messages: [text('u1', 'user', 'hi')],
    })

    await expect(attempt).rejects.toBeInstanceOf(AcpAgentPreparationError)
    await expect(attempt).rejects.toThrow(
      'could not switch to the model "chosen-model"',
    )
    expect(acp.turns).toHaveLength(0)
  })
})

describe('ACP sessions: leaving Full access', () => {
  it("does not let acpx restore the CLI's unattended mode under a stricter one", async () => {
    // acpx keeps the mode a Full access turn set and replays it whenever it
    // has to replace a session the CLI can no longer resume.
    for (const [accessMode, kept] of [
      ['manual', 'default'],
      ['auto', 'default'],
      ['full', 'bypassPermissions'],
    ] as const) {
      const { agent, runtime, stateDir } = await fixture()
      const sessionKey = key(agent.id, 'c1')
      const store = createFileSessionStore({ stateDir })
      await store.save({
        schema: 'acpx.session.v1',
        acpxRecordId: sessionKey,
        acpSessionId: 'cli-session',
        agentCommand: 'claude',
        cwd: '/',
        name: sessionKey,
        createdAt: '2026-12-01T00:00:00.000Z',
        lastUsedAt: '2026-12-01T00:00:00.000Z',
        lastSeq: 0,
        eventLog: {
          active_path: '',
          segment_count: 0,
          max_segment_bytes: 0,
          max_segments: 0,
          last_write_error: null,
        },
        closed: false,
        messages: [],
        updated_at: '2026-12-01T00:00:00.000Z',
        cumulative_token_usage: {},
        request_token_usage: {},
        acpx: {
          desired_mode_id: 'bypassPermissions',
          current_model_id: 'chosen-model',
        },
      } as never)
      expect((await store.load(sessionKey))?.acpx?.desired_mode_id).toBe(
        'bypassPermissions',
      )

      await collect(
        await runtime.stream({
          agent,
          conversationId: 'c1',
          browserToolLeaseToken: LEASE,
          readOnly: false,
          accessMode,
          messages: [text('u1', 'user', 'hello')],
        }),
      )
      const record = await store.load(sessionKey)
      expect(record?.acpx?.desired_mode_id).toBe(kept)
      expect(record?.acpx?.current_model_id).toBe('chosen-model')
    }
  })
})

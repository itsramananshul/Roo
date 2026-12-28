/**
 * @license
 * Copyright 2025 BrowserOS
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { afterEach, describe, expect, it, spyOn } from 'bun:test'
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
  AcpRuntimeEvent,
  AcpRuntimeHandle,
  AcpRuntimeTurn,
  AcpRuntimeTurnInput,
  AcpRuntimeTurnResult,
  AcpSessionRecord,
} from 'acpx/runtime'
import { createFileSessionStore } from 'acpx/runtime'
import { readUIMessageStream, type UIMessage, type UIMessageChunk } from 'ai'
import { accessModeSection } from '../../../../src/agent/access-mode-rules'
import { ChatService } from '../../../../src/api/services/chat-service'
import {
  AcpAgentPreparationError,
  AcpAgentRuntime,
  AcpAgentSessionBusyError,
} from '../../../../src/lib/agents/acp/acp-agent-runtime'
import { ROO_ACP_INSTRUCTIONS } from '../../../../src/lib/agents/acp/roo-instructions'
import type { AcpAgentDefinition } from '../../../../src/lib/agents/agent-types'
import { DbConversationStore } from '../../../../src/lib/conversations/conversation-store'
import { openRooDatabase } from '../../../../src/lib/db/client'
import { logger } from '../../../../src/lib/logger'

const temporaryDirectories: string[] = []
const BROWSER_TOOL_LEASE_TOKEN = 'runtime-test-lease'

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((path) => rm(path, { recursive: true, force: true })),
  )
})

async function runtimeFixture(options: {
  adapter?: AcpAgentDefinition['type']
  runtime?: RecordingAcpRuntime
  agent?: Partial<AcpAgentDefinition>
  idleTimeoutMs?: number
}) {
  const root = await mkdtemp(join(tmpdir(), 'acp-agent-runtime-'))
  temporaryDirectories.push(root)
  const resourcesDir = join(root, 'resources')

  const adapter = options.adapter ?? 'claude'
  const agent: AcpAgentDefinition = {
    id: `${adapter}-agent-id`,
    name: adapter === 'claude' ? 'Claude Code' : 'Codex',
    type: adapter,
    createdAt: 1,
    updatedAt: 1,
    ...options.agent,
  }
  const acpRuntime = options.runtime ?? new RecordingAcpRuntime()
  const providerSettings: AcpxProviderSettings[] = []
  const stateDir = join(root, 'state')
  const runtime = new AcpAgentRuntime({
    serverPort: 9100,
    rooDir: root,
    resourcesDir,
    stateDir,
    idleTimeoutMs: options.idleTimeoutMs,
    createProvider(settings) {
      providerSettings.push(settings)
      return createAcpxProvider({ ...settings, runtime: acpRuntime })
    },
  })

  return { acpRuntime, agent, providerSettings, runtime, stateDir }
}

function textMessage(
  id: string,
  role: UIMessage['role'],
  text: string,
): UIMessage {
  return { id, role, parts: [{ type: 'text', text }] }
}

async function collect(
  stream: ReadableStream<UIMessageChunk>,
): Promise<UIMessageChunk[]> {
  const parts: UIMessageChunk[] = []
  for await (const part of stream) parts.push(part)
  return parts
}

/**
 * Renders a launch argv as one searchable string. POSIX prefixes the environment
 * as `env KEY=VALUE`; on Windows the launcher passes the same values inside the
 * base64 payload a node wrapper decodes, so the payload is inlined here to make
 * assertions see identical text on both platforms.
 */
function launchCommandText(override: string | string[]): string {
  const argv = Array.isArray(override) ? override : [override]
  const payload = argv[argv.indexOf('--eval') + 2]
  if (payload) {
    try {
      const decoded = JSON.parse(
        Buffer.from(payload, 'base64url').toString('utf8'),
      ) as { argv: string[]; env: Record<string, string> }
      const env = Object.entries(decoded.env).map(
        ([key, value]) => `${key}=${value}`,
      )
      return [...env, ...decoded.argv].join('\n')
    } catch {
      // Not a launcher payload after all; fall through to the raw argv.
    }
  }
  return argv.join('\n')
}

describe('AcpAgentRuntime', () => {
  it('streams Claude directly through the ACP provider with Roo policy', async () => {
    const acpRuntime = new RecordingAcpRuntime({
      turns: [[{ type: 'text_delta', text: 'hello', stream: 'output' }]],
    })
    const fixture = await runtimeFixture({
      runtime: acpRuntime,
      agent: { modelId: 'claude-opus-4-1', reasoningEffort: 'high' },
    })
    const abortController = new AbortController()

    const parts = await collect(
      await fixture.runtime.stream({
        agent: fixture.agent,
        conversationId: 'conversation-1',
        browserToolLeaseToken: BROWSER_TOOL_LEASE_TOKEN,
        readOnly: false,
        messages: [textMessage('user-1', 'user', 'say hello')],
        browserContext: { windowId: 7 },
        abortSignal: abortController.signal,
      }),
    )

    expect(parts).toContainEqual({
      type: 'text-delta',
      id: expect.any(String),
      delta: 'hello',
    })
    expect(fixture.providerSettings).toHaveLength(1)
    expect(fixture.providerSettings[0]).toMatchObject({
      agent: 'claude',
      cwd: expect.any(String),
      sessionKey: 'acp:claude-agent-id:conversation-1',
      sessionMode: 'persistent',
      permissionMode: 'approve-all',
      nonInteractivePermissions: 'deny',
      sessionOptions: {
        model: 'claude-opus-4-1',
        systemPrompt: {
          append: `${ROO_ACP_INSTRUCTIONS}\n${accessModeSection('full')}\n`,
        },
      },
      mcpServers: [
        {
          type: 'http',
          name: 'roo',
          // Claude Code's lifted per-call limit, less the hand-back margin.
          url: 'http://127.0.0.1:9100/mcp?call_budget_ms=2147453647',
          headers: {
            'X-Roo-Internal-Lease': BROWSER_TOOL_LEASE_TOKEN,
          },
        },
      ],
    })
    expect(acpRuntime.setModeCalls).toEqual(['bypassPermissions'])
    expect(acpRuntime.setConfigOptionCalls).toEqual([
      { key: 'effort', value: 'high' },
    ])
    // The turn's signal reaches the prompt, combined with the stall watchdog's.
    const promptSignal = acpRuntime.startTurnCalls[0]?.signal
    expect(promptSignal?.aborted).toBe(false)
    abortController.abort()
    expect(promptSignal?.aborted).toBe(true)
  })

  it('replaces the process when access narrows and does not grant unattended mode', async () => {
    const acpRuntime = new RecordingAcpRuntime({
      turns: [
        [{ type: 'text_delta', text: 'first answer', stream: 'output' }],
        [{ type: 'text_delta', text: 'second answer', stream: 'output' }],
      ],
    })
    const fixture = await runtimeFixture({ runtime: acpRuntime })
    const firstTurn = [textMessage('user-1', 'user', 'look around')]

    await collect(
      await fixture.runtime.stream({
        agent: fixture.agent,
        conversationId: 'conversation-access',
        browserToolLeaseToken: BROWSER_TOOL_LEASE_TOKEN,
        readOnly: false,
        accessMode: 'full',
        messages: firstTurn,
      }),
    )
    expect(acpRuntime.setModeCalls).toEqual(['bypassPermissions'])

    await collect(
      await fixture.runtime.stream({
        agent: fixture.agent,
        conversationId: 'conversation-access',
        browserToolLeaseToken: BROWSER_TOOL_LEASE_TOKEN,
        readOnly: false,
        accessMode: 'manual',
        messages: [
          ...firstTurn,
          textMessage('assistant-1', 'assistant', 'first answer'),
        ],
      }),
    )

    // The mode is part of the policy fingerprint, so the full-access process is
    // replaced rather than reused, and the replacement, which resumes the same
    // session, is taken out of the unattended mode.
    expect(fixture.providerSettings).toHaveLength(2)
    expect(
      fixture.providerSettings[1]?.sessionOptions.systemPrompt?.append,
    ).toContain('## Manual mode')
    expect(acpRuntime.setModeCalls).toEqual(['bypassPermissions', 'default'])
  })

  it('sends complete initial history and only the new turn on continuation', async () => {
    const acpRuntime = new RecordingAcpRuntime({
      turns: [
        [{ type: 'text_delta', text: 'first answer', stream: 'output' }],
        [{ type: 'text_delta', text: 'second answer', stream: 'output' }],
      ],
    })
    const fixture = await runtimeFixture({ runtime: acpRuntime })
    const initialMessages: UIMessage[] = [
      textMessage('user-1', 'user', 'seed question'),
      textMessage('assistant-1', 'assistant', 'seed answer'),
      {
        id: 'user-2',
        role: 'user',
        parts: [
          { type: 'text', text: 'inspect this image' },
          {
            type: 'file',
            mediaType: 'image/png',
            url: 'data:image/png;base64,Zm9v',
          },
        ],
      },
    ]

    await collect(
      await fixture.runtime.stream({
        agent: fixture.agent,
        conversationId: 'conversation-2',
        browserToolLeaseToken: BROWSER_TOOL_LEASE_TOKEN,
        readOnly: false,
        messages: initialMessages,
      }),
    )
    await collect(
      await fixture.runtime.stream({
        agent: fixture.agent,
        conversationId: 'conversation-2',
        browserToolLeaseToken: BROWSER_TOOL_LEASE_TOKEN,
        readOnly: false,
        messages: [
          ...initialMessages,
          textMessage('assistant-2', 'assistant', 'first answer'),
          textMessage('user-3', 'user', 'follow up only'),
        ],
      }),
    )

    expect(acpRuntime.startTurnCalls).toHaveLength(2)
    expect(acpRuntime.startTurnCalls[0]?.text).toContain('seed question')
    expect(acpRuntime.startTurnCalls[0]?.text).toContain('seed answer')
    expect(acpRuntime.startTurnCalls[0]?.text).toContain('inspect this image')
    expect(acpRuntime.startTurnCalls[0]?.attachments).toEqual([
      { mediaType: 'image/png', data: 'Zm9v' },
    ])
    expect(acpRuntime.startTurnCalls[1]?.text).toBe('User: follow up only')
    expect(acpRuntime.startTurnCalls[1]?.attachments).toBeUndefined()
    expect(fixture.providerSettings).toHaveLength(1)
  })

  it('restores history when a replacement session emits only a startup notice', async () => {
    const fixture = await runtimeFixture({})
    const sessionKey = 'acp:claude-agent-id:legacy-conversation'
    const store = createFileSessionStore({ stateDir: fixture.stateDir })
    const timestamp = new Date(0).toISOString()
    const legacyRecord: AcpSessionRecord = {
      schema: 'acpx.session.v1',
      acpxRecordId: sessionKey,
      acpSessionId: 'legacy-session',
      agentCommand: 'npx -y @agentclientprotocol/claude-agent-acp@^0.31.0',
      cwd: process.cwd(),
      createdAt: timestamp,
      lastUsedAt: timestamp,
      lastSeq: 1,
      eventLog: {
        active_path: 'events.jsonl',
        segment_count: 0,
        max_segment_bytes: 1024,
        max_segments: 1,
      },
      messages: [
        { User: { id: 'legacy-user', content: [{ Text: 'old prompt' }] } },
      ],
      updated_at: timestamp,
      cumulative_token_usage: {},
      request_token_usage: {},
    }
    await store.save(legacyRecord)
    fixture.acpRuntime.ensureSessionHook = async () => {
      await store.save({
        ...legacyRecord,
        acpSessionId: 'fresh-session',
        agentCommand: 'env PATH=/bin claude-agent-acp',
        agentArgv: ['env', 'PATH=/bin', 'claude-agent-acp'],
        messages: [
          {
            Agent: {
              content: [
                { Text: 'Auto mode unavailable; using Accept edits instead.' },
              ],
              tool_results: {},
            },
          },
        ],
      })
    }

    await collect(
      await fixture.runtime.stream({
        agent: fixture.agent,
        conversationId: 'legacy-conversation',
        browserToolLeaseToken: BROWSER_TOOL_LEASE_TOKEN,
        readOnly: false,
        messages: [
          textMessage('user-old', 'user', 'previous UI prompt'),
          textMessage('assistant-old', 'assistant', 'previous UI answer'),
          textMessage('user-new', 'user', 'new prompt'),
        ],
      }),
    )

    expect(fixture.acpRuntime.startTurnCalls[0]?.text).toContain(
      'previous UI prompt',
    )
    expect(fixture.acpRuntime.startTurnCalls[0]?.text).toContain(
      'previous UI answer',
    )
    expect(fixture.acpRuntime.startTurnCalls[0]?.text).toContain('new prompt')
  })

  it('assigns a distinct nonempty ID to every streamed assistant reply', async () => {
    const fixture = await runtimeFixture({
      idleTimeoutMs: 0,
      runtime: new RecordingAcpRuntime({
        turns: [
          [{ type: 'text_delta', text: 'first answer', stream: 'output' }],
          [{ type: 'text_delta', text: 'second answer', stream: 'output' }],
        ],
      }),
    })
    const history: UIMessage[] = []
    for (const turn of [1, 2]) {
      history.push(textMessage(`user-${turn}`, 'user', `question ${turn}`))
      await collect(
        await fixture.runtime.stream({
          agent: fixture.agent,
          conversationId: 'unique-replies',
          browserToolLeaseToken: BROWSER_TOOL_LEASE_TOKEN,
          readOnly: false,
          messages: [...history],
          onFinish: ({ messages }) => {
            const reply = messages.at(-1)
            if (!reply) throw new Error('Missing assistant reply')
            expect(reply.role).toBe('assistant')
            expect(reply.id).not.toBe('')
            expect(history.some((message) => message.id === reply.id)).toBe(
              false,
            )
            history.push(reply)
          },
        }),
      )
    }
    expect(
      history.filter((message) => message.role === 'assistant'),
    ).toHaveLength(2)
    await fixture.runtime.closeAllForAgent(fixture.agent.id)
  })

  it('sends only the latest turn when a persisted agent has real user history', async () => {
    const fixture = await runtimeFixture({})
    await saveAgentRecord(fixture, 'resumed', [
      { User: { id: 'old', content: [{ Text: 'old question' }] } },
    ])
    await collect(
      await fixture.runtime.stream(historyInput(fixture, 'resumed')),
    )
    expect(fixture.acpRuntime.startTurnCalls[0]?.text).toBe(
      'User: new question',
    )
  })

  it.each([
    [
      'Unable to enable full access for claude',
      (runtime: RecordingAcpRuntime) => {
        runtime.setModeHook = async () => {
          throw new Error('bad key fake-key-0123456789')
        }
      },
    ],
    [
      'ACP adapter claude has no full-access mode',
      (runtime: RecordingAcpRuntime) => {
        runtime.setMode = undefined as never
      },
    ],
  ])('logs "%s" in full', async (message, prepare) => {
    const fixture = await runtimeFixture({})
    prepare(fixture.acpRuntime)
    const logged = spyOn(logger, 'error').mockImplementation(() => {})
    try {
      await expect(
        fixture.runtime.stream(historyInput(fixture, 'full-access')),
      ).rejects.toThrow('could not start')
      expect(logged.mock.calls).toEqual([
        [
          'ACP agent preparation failed',
          expect.objectContaining({ error: message }),
        ],
      ])
    } finally {
      logged.mockRestore()
    }
  })

  it('starts fresh when restoring the old agent fails during setup', async () => {
    const fixture = await runtimeFixture({})
    const store = await saveAgentRecord(fixture, 'setup-failure', [
      { User: { id: 'old', content: [{ Text: 'old question' }] } },
    ])
    fixture.acpRuntime.setModeHook = async () => {
      if (fixture.acpRuntime.ensureSessionCalls.length === 1)
        throw resumeError()
    }
    fixture.acpRuntime.ensureSessionHook = async (input) => {
      if (fixture.acpRuntime.ensureSessionCalls.length === 2) {
        const record = await store.load(input.sessionKey)
        if (!record) throw new Error('Missing saved agent session')
        expect(record.acpx?.reset_on_next_ensure).toBe(true)
        await store.save({ ...record, messages: [], acpx: {} })
      }
    }
    await collect(
      await fixture.runtime.stream(historyInput(fixture, 'setup-failure')),
    )
    expect(fixture.acpRuntime.ensureSessionCalls).toHaveLength(2)
    expect(fixture.acpRuntime.startTurnCalls).toHaveLength(1)
    expect(fixture.acpRuntime.startTurnCalls[0]?.text).toContain('old answer')
    expect(fixture.acpRuntime.startTurnCalls[0]?.text).toContain('new question')
  })

  it('retries a resume failure before output and persists only the successful reply', async () => {
    const fixture = await runtimeFixture({
      runtime: new RecordingAcpRuntime({
        turns: [
          [],
          [{ type: 'text_delta', text: 'recovered answer', stream: 'output' }],
        ],
        results: [resumeFailure()],
      }),
    })
    await saveAgentRecord(fixture, 'stream-failure', [
      { User: { id: 'old', content: [{ Text: 'old question' }] } },
    ])
    const finished: UIMessage[][] = []
    const parts = await collect(
      await fixture.runtime.stream({
        ...historyInput(fixture, 'stream-failure'),
        onFinish: ({ messages }) => {
          finished.push(messages)
        },
      }),
    )
    expect(fixture.acpRuntime.startTurnCalls).toHaveLength(2)
    expect(fixture.acpRuntime.startTurnCalls[0]?.text).toBe(
      'User: new question',
    )
    expect(fixture.acpRuntime.startTurnCalls[1]?.text).toContain('old answer')
    expect(parts.filter((part) => part.type === 'error')).toEqual([])
    expect(parts.filter((part) => part.type === 'start')).toHaveLength(1)
    expect(parts.filter((part) => part.type === 'finish')).toHaveLength(1)
    expect(finished).toHaveLength(1)
    expect(finished[0]?.at(-1)?.parts).toContainEqual({
      type: 'text',
      text: 'recovered answer',
      state: 'done',
    })
  })

  it('stops after one fresh-session retry', async () => {
    const fixture = await runtimeFixture({
      runtime: new RecordingAcpRuntime({
        results: [resumeFailure(), resumeFailure()],
      }),
    })
    const parts = await collect(
      await fixture.runtime.stream(historyInput(fixture, 'twice-failed')),
    )
    expect(fixture.acpRuntime.startTurnCalls).toHaveLength(2)
    expect(parts.filter((part) => part.type === 'error')).toHaveLength(1)
  })

  for (const activity of [
    { type: 'text_delta', text: 'already started', stream: 'output' },
    {
      type: 'tool_call',
      toolCallId: 'tool-1',
      title: 'Click button',
      status: 'in_progress',
      rawInput: { button: 'Submit' },
    },
  ] satisfies AcpRuntimeEvent[]) {
    it(`does not retry after ${activity.type} activity`, async () => {
      const fixture = await runtimeFixture({
        runtime: new RecordingAcpRuntime({
          turns: [[activity]],
          results: [resumeFailure()],
        }),
      })
      const parts = await collect(
        await fixture.runtime.stream(historyInput(fixture, 'already-started')),
      )
      expect(fixture.acpRuntime.startTurnCalls).toHaveLength(1)
      expect(fixture.acpRuntime.closeCalls).toHaveLength(0)
      expect(parts.filter((part) => part.type === 'error')).toHaveLength(1)
    })
  }

  it('honors cancellation while recovering a stale session', async () => {
    const controller = new AbortController()
    const fixture = await runtimeFixture({
      runtime: new RecordingAcpRuntime({ results: [resumeFailure()] }),
    })
    fixture.acpRuntime.closeHook = async () => controller.abort()
    await collect(
      await fixture.runtime.stream({
        ...historyInput(fixture, 'cancel-recovery'),
        abortSignal: controller.signal,
      }),
    )
    expect(fixture.acpRuntime.startTurnCalls).toHaveLength(1)
    expect(fixture.acpRuntime.ensureSessionCalls).toHaveLength(1)
  })

  it('keeps the conversation locked while replacing a stale agent', async () => {
    const fixture = await runtimeFixture({
      runtime: new RecordingAcpRuntime({ results: [resumeFailure()] }),
    })
    const closing = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    fixture.acpRuntime.closeHook = async () => {
      closing.resolve()
      await release.promise
    }
    const input = historyInput(fixture, 'locked-recovery')
    const first = await fixture.runtime.stream(input)
    await closing.promise
    try {
      await expect(fixture.runtime.stream(input)).rejects.toBeInstanceOf(
        AcpAgentSessionBusyError,
      )
    } finally {
      release.resolve()
    }
    await collect(first)
    expect(fixture.acpRuntime.startTurnCalls).toHaveLength(2)
  })

  it('restores saved text while omitting an interrupted tool call', async () => {
    const fixture = await runtimeFixture({})
    const input = historyInput(fixture, 'interrupted-tool')
    input.messages[1].parts.push({
      type: 'dynamic-tool',
      toolName: 'browser_click',
      toolCallId: 'partial',
      state: 'input-streaming',
      input: undefined,
    })
    const parts = await collect(await fixture.runtime.stream(input))
    expect(parts.filter((part) => part.type === 'error')).toEqual([])
    expect(fixture.acpRuntime.startTurnCalls[0]?.text).toContain('old answer')
    expect(fixture.acpRuntime.startTurnCalls[0]?.text).not.toContain(
      'browser_click',
    )
  })

  it('continues with the new request when legacy display messages cannot be converted', async () => {
    const fixture = await runtimeFixture({})
    const input = historyInput(fixture, 'legacy-message')
    input.messages[1] = {
      id: 'legacy',
      role: 'assistant',
      content: 'old schema',
    } as unknown as UIMessage
    await collect(await fixture.runtime.stream(input))
    expect(fixture.acpRuntime.startTurnCalls[0]?.text).toBe(
      'User: new question',
    )
  })

  it('continues whatever the parts of an older message look like', async () => {
    for (const parts of [
      null,
      'old',
      [null],
      [{ text: 'old' }],
      [{ type: 'text' }],
      [{ type: 'file', mimeType: 'image/png' }],
      [{ type: 'tool-invocation', toolInvocation: {} }],
    ]) {
      for (const role of ['user', 'assistant']) {
        const fixture = await runtimeFixture({})
        const input = historyInput(fixture, 'legacy-message')
        input.messages[1] = { id: 'legacy', role, parts } as never
        await collect(await fixture.runtime.stream(input))
        expect(fixture.acpRuntime.startTurnCalls[0]?.text).toEndWith(
          'User: new question',
        )
      }
    }
  })

  it('persists every reply in SQLite across newtab, sidepanel, and a cold restart', async () => {
    const fixture = await runtimeFixture({
      idleTimeoutMs: 0,
      runtime: new RecordingAcpRuntime({
        turns: ['opened HN', 'we highlighted comments', 'I remember'].map(
          (text) => [{ type: 'text_delta', text, stream: 'output' }],
        ),
      }),
    })
    const handle = openRooDatabase({
      dbPath: join(fixture.stateDir, 'history.sqlite'),
    })
    const store = new DbConversationStore({ db: handle.db })
    const conversationId = 'persisted-history'
    const initial = [
      textMessage('original-user', 'user', 'Highlight insightful comments'),
      textMessage('', 'assistant', 'I highlighted 10 comments'),
    ]
    try {
      await store.save({
        id: conversationId,
        targetType: 'claude',
        agentId: fixture.agent.id,
        messages: initial,
      })
      for (const [index, message] of [
        'open hn',
        'what did we do before?',
        'remember this',
      ].entries()) {
        if (index === 2)
          await fixture.runtime.closeAllForAgent(fixture.agent.id)
        // A new service instance must reload the transcript from SQLite.
        const service = new ChatService({
          sessionStore: {
            get: () => undefined,
            set: () => {},
            remove: () => false,
            delete: async () => false,
            count: () => 0,
          } as never,
          browser: { resolveTabIds: async () => new Map() } as never,
          browserMcp: {
            createLease: () => ({
              token: BROWSER_TOOL_LEASE_TOKEN,
              updateBrowserContext: () => {},
              revoke: () => {},
            }),
          } as never,
          serverPort: 9100,
          acpAgentStore: { get: async () => fixture.agent },
          acpRuntime: fixture.runtime,
          conversationStore: store,
        })
        const response = await service.processMessage(
          {
            target: { type: 'claude', agentId: fixture.agent.id },
            conversationId,
            message,
            isScheduledTask: false,
            mode: 'agent',
            origin: index === 0 ? 'newtab' : 'sidepanel',
          },
          new AbortController().signal,
        )
        expect(await response.text()).not.toContain('"type":"error"')
      }
      const saved = await store.get(conversationId)
      if (!saved) throw new Error('Missing saved conversation')
      expect(saved.messages).toHaveLength(8)
      // A reply saved without an id gets one.
      expect(saved.messages.slice(0, 2)).toEqual([
        initial[0],
        { ...initial[1], id: 'saved-1' },
      ])
      const replies = saved.messages
        .filter((message) => message.role === 'assistant')
        .slice(1)
      expect(replies).toHaveLength(3)
      expect(replies.every((message) => message.id.length > 0)).toBe(true)
      expect(new Set(replies.map((message) => message.id)).size).toBe(3)
      expect(fixture.acpRuntime.startTurnCalls[2]?.text).toContain(
        'I highlighted 10 comments',
      )
      expect(fixture.acpRuntime.startTurnCalls[2]?.text).toContain(
        'we highlighted comments',
      )
      expect(saved.lastUserMessage).toBe('remember this')
    } finally {
      await fixture.runtime.closeAllForAgent(fixture.agent.id)
      handle.sqlite.close()
    }
  })

  it('does not save or remember a Codex usage limit as its reply', async () => {
    // codex-acp sends the failure as text first, then as the turn's error.
    const limit = "You've hit your usage limit. Try again at 3:00 PM."
    const fixture = await runtimeFixture({
      adapter: 'codex',
      runtime: new RecordingAcpRuntime({
        turns: [
          [{ type: 'text_delta', text: `${limit}\n\n`, stream: 'output' }],
        ],
        results: [{ status: 'failed', error: { message: limit } }],
      }),
    })
    const saves: UIMessage[][] = []
    const learned: string[] = []
    const service = new ChatService({
      sessionStore: {
        get: () => undefined,
        set: () => {},
        remove: () => false,
        delete: async () => false,
        count: () => 0,
      } as never,
      browser: { resolveTabIds: async () => new Map() } as never,
      browserMcp: {
        createLease: () => ({
          token: BROWSER_TOOL_LEASE_TOKEN,
          updateBrowserContext: () => {},
          revoke: () => {},
        }),
      } as never,
      serverPort: 9100,
      acpAgentStore: { get: async () => fixture.agent },
      acpRuntime: fixture.runtime,
      conversationStore: {
        get: async () => null,
        save: async (input: { messages: UIMessage[] }) => {
          saves.push(structuredClone(input.messages))
        },
      } as never,
      memory: {
        retrieve: async () => ({ candidates: [], notes: [], summaries: [] }),
        learn: async (input: { assistantMessage: string }) => {
          learned.push(input.assistantMessage)
        },
      } as never,
    })
    const response = await service.processMessage(
      {
        target: { type: 'codex', agentId: fixture.agent.id },
        conversationId: crypto.randomUUID(),
        message: 'Book me a table',
        isScheduledTask: false,
        mode: 'agent',
        origin: 'sidepanel',
      },
      new AbortController().signal,
    )
    const body = await response.text()
    await fixture.runtime.closeAllForAgent(fixture.agent.id)

    expect(body.split(limit)).toHaveLength(2)
    expect(body).toContain(JSON.stringify({ type: 'error', errorText: limit }))
    expect(saves.at(-1)?.map((message) => message.role)).toEqual(['user'])
    expect(learned).toEqual([])
  })

  it('uses Codex config and falls back across full-access mode ids', async () => {
    const acpRuntime = new RecordingAcpRuntime({
      rejectedModes: ['agent-full-access'],
    })
    const fixture = await runtimeFixture({
      adapter: 'codex',
      runtime: acpRuntime,
      agent: { modelId: 'gpt-5.4', reasoningEffort: 'xhigh' },
    })

    await collect(
      await fixture.runtime.stream({
        agent: fixture.agent,
        conversationId: 'conversation-3',
        browserToolLeaseToken: BROWSER_TOOL_LEASE_TOKEN,
        readOnly: false,
        messages: [textMessage('user-1', 'user', 'work')],
      }),
    )

    expect(acpRuntime.setModeCalls).toEqual([
      'agent-full-access',
      'full-access',
    ])
    expect(acpRuntime.setConfigOptionCalls).toEqual([
      { key: 'reasoning_effort', value: 'xhigh' },
    ])
    expect(fixture.providerSettings[0]?.sessionOptions).toEqual({})
    const codexCommand = launchCommandText(
      fixture.providerSettings[0]?.agentRegistryOverrides?.codex ?? '',
    )
    expect(codexCommand).toContain('CODEX_CONFIG=')
    expect(codexCommand).toContain('"model":"gpt-5.4"')
    expect(codexCommand).toContain('"model_reasoning_effort":"xhigh"')
  })

  it('inlines text files before the turn reaches ACP', async () => {
    const fixture = await runtimeFixture({})

    await collect(
      await fixture.runtime.stream({
        agent: fixture.agent,
        conversationId: 'conversation-text-file',
        browserToolLeaseToken: BROWSER_TOOL_LEASE_TOKEN,
        readOnly: false,
        messages: [
          {
            id: 'user-1',
            role: 'user',
            parts: [
              { type: 'text', text: 'inspect this' },
              {
                type: 'file',
                filename: 'notes.txt',
                mediaType: 'text/plain',
                url: 'data:text/plain;base64,aGVsbG8=',
              },
            ],
          },
        ],
      }),
    )

    expect(fixture.acpRuntime.startTurnCalls[0]?.text).toContain(
      '[File: notes.txt]\nhello',
    )
    expect(fixture.acpRuntime.startTurnCalls[0]?.attachments).toBeUndefined()
  })

  it('rejects with a preparation error and retains no session when preparation fails', async () => {
    const fixture = await runtimeFixture({
      runtime: new RecordingAcpRuntime({
        ensureError: new Error('native adapter is unavailable'),
      }),
    })

    await expect(
      fixture.runtime.stream({
        agent: fixture.agent,
        conversationId: 'conversation-4',
        browserToolLeaseToken: BROWSER_TOOL_LEASE_TOKEN,
        readOnly: false,
        messages: [textMessage('user-1', 'user', 'hello')],
      }),
    ).rejects.toEqual(
      new AcpAgentPreparationError(
        `${fixture.agent.name} could not start. Check that it works in a terminal, then send your message again, or pick another agent.`,
      ),
    )
    expect(
      await fixture.runtime.close(fixture.agent.id, 'conversation-4'),
    ).toBe(false)
  })

  it('surfaces the ACP turn failure message', async () => {
    const fixture = await runtimeFixture({
      runtime: new RecordingAcpRuntime({
        results: [
          {
            status: 'failed',
            error: {
              message:
                'Internal error: Usage credits are required for long context requests.',
              code: 'usage_credits_required',
            },
          },
        ],
      }),
    })

    const parts = await collect(
      await fixture.runtime.stream({
        agent: fixture.agent,
        conversationId: 'conversation-turn-failure',
        browserToolLeaseToken: BROWSER_TOOL_LEASE_TOKEN,
        readOnly: false,
        messages: [textMessage('user-1', 'user', 'hello')],
      }),
    )

    expect(parts.filter((part) => part.type === 'error')).toEqual([
      {
        type: 'error',
        errorText:
          'Internal error: Usage credits are required for long context requests.',
      },
    ])
  })

  it('cancels an interrupted prompt but keeps the session, so the next turn continues it', async () => {
    const acpRuntime = new RecordingAcpRuntime({
      turns: [
        [{ type: 'text_delta', text: 'checking the 9am', stream: 'output' }],
        [{ type: 'text_delta', text: 'booked the 10am', stream: 'output' }],
      ],
      holdUntilAborted: [0],
    })
    const fixture = await runtimeFixture({ runtime: acpRuntime })
    // What ChatService passes for a turn: its own controller combined with
    // the run's signal. "Steer now" aborts only the turn's controller.
    const run = new AbortController()
    const turn = new AbortController()
    const first: UIMessage[] = [textMessage('user-1', 'user', 'book 9am')]
    let finished: { messages: UIMessage[]; isAborted: boolean } | undefined
    const stream = await fixture.runtime.stream({
      agent: fixture.agent,
      conversationId: 'conversation-steer-now',
      browserToolLeaseToken: BROWSER_TOOL_LEASE_TOKEN,
      readOnly: false,
      messages: first,
      abortSignal: AbortSignal.any([run.signal, turn.signal]),
      onFinish: (result) => {
        finished = result
      },
    })
    const reader = stream.getReader()
    const parts: UIMessageChunk[] = []
    while (!parts.some((part) => part.type === 'text-delta')) {
      const next = await reader.read()
      if (next.done) throw new Error('turn ended before its first text')
      parts.push(next.value)
    }
    turn.abort(new DOMException('Interrupted', 'AbortError'))
    while (true) {
      const next = await reader.read()
      if (next.done) break
      parts.push(next.value)
    }

    // The prompt was cancelled through its signal; nothing was closed.
    expect(acpRuntime.startTurnCalls[0]?.signal?.aborted).toBe(true)
    expect(run.signal.aborted).toBe(false)
    expect(acpRuntime.closeCalls).toEqual([])
    expect(finished?.isAborted).toBe(true)
    const partial = finished?.messages.at(-1)
    expect(partial?.role).toBe('assistant')
    expect(partial?.parts).toContainEqual(
      expect.objectContaining({ type: 'text', text: 'checking the 9am' }),
    )

    // The same process takes the steer as its next turn, and only the new
    // message is sent: the CLI already holds the interrupted exchange.
    await collect(
      await fixture.runtime.stream({
        agent: fixture.agent,
        conversationId: 'conversation-steer-now',
        browserToolLeaseToken: BROWSER_TOOL_LEASE_TOKEN,
        readOnly: false,
        messages: [
          ...first,
          ...(partial ? [partial] : []),
          textMessage('user-2', 'user', 'make it 10am'),
        ],
        abortSignal: run.signal,
      }),
    )
    expect(fixture.providerSettings).toHaveLength(1)
    expect(acpRuntime.startTurnCalls).toHaveLength(2)
    expect(acpRuntime.startTurnCalls[1]?.text).toBe('User: make it 10am')
    expect(acpRuntime.closeCalls).toEqual([])
  })

  it('closes only the selected persistent ACP session', async () => {
    const fixture = await runtimeFixture({})
    await collect(
      await fixture.runtime.stream({
        agent: fixture.agent,
        conversationId: 'conversation-5',
        browserToolLeaseToken: BROWSER_TOOL_LEASE_TOKEN,
        readOnly: false,
        messages: [textMessage('user-1', 'user', 'hello')],
      }),
    )

    expect(
      await fixture.runtime.close(fixture.agent.id, 'conversation-5', {
        discardPersistentState: true,
      }),
    ).toBe(true)
    expect(fixture.acpRuntime.closeCalls).toEqual([
      { reason: 'close', discardPersistentState: true },
    ])
    expect(
      await fixture.runtime.close(fixture.agent.id, 'conversation-5'),
    ).toBe(false)
  })

  it('rejects overlapping turns until the active stream ends', async () => {
    const fixture = await runtimeFixture({})
    const input = {
      agent: fixture.agent,
      conversationId: 'conversation-6',
      browserToolLeaseToken: BROWSER_TOOL_LEASE_TOKEN,
      readOnly: false,
      messages: [textMessage('user-1', 'user', 'hello')],
    }
    const firstStream = await fixture.runtime.stream(input)

    await expect(fixture.runtime.stream(input)).rejects.toBeInstanceOf(
      AcpAgentSessionBusyError,
    )

    await collect(firstStream)
    await collect(
      await fixture.runtime.stream({
        ...input,
        messages: [
          ...input.messages,
          textMessage('user-2', 'user', 'try again'),
        ],
      }),
    )
    expect(fixture.acpRuntime.startTurnCalls).toHaveLength(2)
  })

  it('closes every loaded session for a deleted agent', async () => {
    const fixture = await runtimeFixture({})
    for (const conversationId of ['conversation-7', 'conversation-8']) {
      await collect(
        await fixture.runtime.stream({
          agent: fixture.agent,
          conversationId,
          browserToolLeaseToken: BROWSER_TOOL_LEASE_TOKEN,
          readOnly: false,
          messages: [textMessage(`user-${conversationId}`, 'user', 'hello')],
        }),
      )
    }

    expect(
      await fixture.runtime.closeAllForAgent(fixture.agent.id, {
        discardPersistentState: true,
      }),
    ).toBe(2)
    expect(fixture.acpRuntime.closeCalls).toEqual([
      { reason: 'agent-delete', discardPersistentState: true },
      { reason: 'agent-delete', discardPersistentState: true },
    ])
  })

  it('lets a running reply finish when its agent is edited, then starts it again', async () => {
    const reply = Promise.withResolvers<void>()
    const closing = Promise.withResolvers<void>()
    const acpRuntime = new RecordingAcpRuntime({
      turns: [[{ type: 'text_delta', text: 'whole reply', stream: 'output' }]],
      holdUntil: { 0: reply.promise },
    })
    acpRuntime.closeHook = () => closing.promise
    const fixture = await runtimeFixture({ runtime: acpRuntime })
    const input = (messages: UIMessage[]) => ({
      agent: fixture.agent,
      conversationId: 'conversation-edited',
      browserToolLeaseToken: BROWSER_TOOL_LEASE_TOKEN,
      readOnly: false,
      messages,
    })
    const first = textMessage('user-1', 'user', 'long job')
    const running = collect(await fixture.runtime.stream(input([first])))
    while (acpRuntime.startTurnCalls.length === 0) await Bun.sleep(1)

    // Saving the edit does not wait for the reply.
    await fixture.runtime.closeAllForAgent(fixture.agent.id, {
      discardPersistentState: true,
      letTurnsFinish: true,
    })
    expect(acpRuntime.closeCalls).toEqual([])

    reply.resolve()
    expect(await running).toContainEqual(
      expect.objectContaining({ type: 'text-delta', delta: 'whole reply' }),
    )
    expect(acpRuntime.closeCalls).toEqual([
      { reason: 'agent-update', discardPersistentState: true },
    ])

    // The next message waits for the old process, then gets a new one that is
    // given the conversation.
    const next = fixture.runtime.stream(
      input([
        first,
        textMessage('assistant-1', 'assistant', 'whole reply'),
        textMessage('user-2', 'user', 'and now'),
      ]),
    )
    await Bun.sleep(20)
    expect(fixture.providerSettings).toHaveLength(1)
    closing.resolve()
    await collect(await next)
    expect(fixture.providerSettings).toHaveLength(2)
    expect(acpRuntime.startTurnCalls[1]?.text).toContain('long job')
    expect(acpRuntime.closeCalls).toHaveLength(1)
  })

  it('closes the idle sessions of an edited agent right away', async () => {
    const fixture = await runtimeFixture({})
    await collect(
      await fixture.runtime.stream({
        agent: fixture.agent,
        conversationId: 'conversation-idle',
        browserToolLeaseToken: BROWSER_TOOL_LEASE_TOKEN,
        readOnly: false,
        messages: [textMessage('user-1', 'user', 'hello')],
      }),
    )
    expect(
      await fixture.runtime.closeAllForAgent(fixture.agent.id, {
        discardPersistentState: true,
        letTurnsFinish: true,
      }),
    ).toBe(1)
    expect(fixture.acpRuntime.closeCalls).toHaveLength(1)
  })

  it('closes idle providers without discarding resumable state', async () => {
    const fixture = await runtimeFixture({ idleTimeoutMs: 5 })
    await collect(
      await fixture.runtime.stream({
        agent: fixture.agent,
        conversationId: 'conversation-9',
        browserToolLeaseToken: BROWSER_TOOL_LEASE_TOKEN,
        readOnly: false,
        messages: [textMessage('user-1', 'user', 'hello')],
      }),
    )

    await new Promise((resolve) => setTimeout(resolve, 20))

    expect(fixture.acpRuntime.closeCalls).toEqual([
      { reason: 'idle', discardPersistentState: false },
    ])
    expect(
      await fixture.runtime.close(fixture.agent.id, 'conversation-9'),
    ).toBe(false)
  })

  it('keeps the agent process when only the MCP lease header changes', async () => {
    const fixture = await runtimeFixture({})
    const request = {
      agent: fixture.agent,
      conversationId: 'conversation-lease',
      readOnly: false,
      messages: [textMessage('user-1', 'user', 'hello')],
    }

    await collect(
      await fixture.runtime.stream({
        ...request,
        browserToolLeaseToken: 'lease-token-one',
      }),
    )
    await collect(
      await fixture.runtime.stream({
        ...request,
        browserToolLeaseToken: 'lease-token-two',
      }),
    )

    expect(fixture.providerSettings).toHaveLength(1)
    expect(fixture.acpRuntime.ensureSessionCalls).toHaveLength(1)
    expect(fixture.acpRuntime.closeCalls).toEqual([])
  })

  it('leaves the saved session once a chat must not be saved', async () => {
    // Not Claude Code: its private chats need more of acpx than the stand-in has
    // (see acp-agent-runtime-stall.test.ts).
    const fixture = await runtimeFixture({ adapter: 'codex' })
    const saved = await saveAgentRecord(fixture, 'continued', [
      { User: { id: 'old', content: [{ Text: 'old question' }] } },
    ])
    const input = historyInput(fixture, 'continued')
    await collect(await fixture.runtime.stream(input))
    await collect(await fixture.runtime.stream({ ...input, persist: false }))

    expect(fixture.providerSettings).toHaveLength(2)
    expect(fixture.acpRuntime.startTurnCalls[1]?.text).toContain('old answer')

    // Deleting the chat drops what is kept of it in memory.
    const sessionKey = fixture.providerSettings[1]?.sessionKey ?? ''
    const unsaved = fixture.providerSettings[1]?.sessionStore
    const record = await saved.load(sessionKey)
    if (!record || !unsaved) throw new Error('Missing agent session')
    await unsaved.save(record)
    expect(await unsaved.load(sessionKey)).toEqual(record)
    await fixture.runtime.close(fixture.agent.id, input.conversationId, {
      discardPersistentState: true,
    })
    expect(await unsaved.load(sessionKey)).toBeUndefined()
  })

  it('replaces the session when the working directory changes', async () => {
    const fixture = await runtimeFixture({})
    const request = {
      agent: fixture.agent,
      conversationId: 'conversation-cwd',
      browserToolLeaseToken: BROWSER_TOOL_LEASE_TOKEN,
      readOnly: false,
      messages: [textMessage('user-1', 'user', 'hello')],
    }

    await collect(await fixture.runtime.stream(request))
    await collect(
      await fixture.runtime.stream({
        ...request,
        agent: { ...fixture.agent, workingDirectory: '/other/workspace' },
      }),
    )

    expect(fixture.providerSettings).toHaveLength(2)
    expect(fixture.acpRuntime.closeCalls).toEqual([
      { reason: 'policy-change', discardPersistentState: false },
    ])
  })

  it('leaves screenshots out of the history a replacement session gets', async () => {
    const picture = 'iVBORw0KGgo'.repeat(1000)
    const acpRuntime = new RecordingAcpRuntime({
      turns: [
        [
          {
            type: 'tool_call',
            tag: 'tool_call_update',
            toolCallId: 'shot',
            title: 'mcp__roo__screenshot',
            status: 'completed',
            text: 'mcp__roo__screenshot (completed)',
            rawOutput: [
              { type: 'text', text: 'Screenshot of page 1' },
              {
                type: 'image',
                source: {
                  type: 'base64',
                  media_type: 'image/png',
                  data: picture,
                },
              },
            ],
          },
          { type: 'text_delta', text: 'first answer', stream: 'output' },
        ],
      ],
    })
    const fixture = await runtimeFixture({ runtime: acpRuntime })
    const request = {
      agent: fixture.agent,
      conversationId: 'conversation-screenshots',
      browserToolLeaseToken: BROWSER_TOOL_LEASE_TOKEN,
      readOnly: false,
      messages: [textMessage('user-1', 'user', 'take a screenshot')],
    }
    let reply: UIMessage | undefined
    for await (const message of readUIMessageStream({
      stream: await fixture.runtime.stream(request),
    }))
      reply = message
    if (!reply) throw new Error('No reply')

    await collect(
      await fixture.runtime.stream({
        ...request,
        agent: { ...fixture.agent, workingDirectory: '/other/workspace' },
        messages: [
          ...request.messages,
          reply,
          textMessage('user-2', 'user', 'go on'),
        ],
      }),
    )

    const text = acpRuntime.startTurnCalls[1]?.text
    expect(text).toContain('Screenshot of page 1')
    expect(text).toContain('first answer')
    expect(text).toContain('go on')
    expect(text).not.toContain(picture)
  })
})

function historyInput(
  fixture: Awaited<ReturnType<typeof runtimeFixture>>,
  conversationId: string,
) {
  return {
    agent: fixture.agent,
    conversationId,
    browserToolLeaseToken: BROWSER_TOOL_LEASE_TOKEN,
    readOnly: false,
    messages: [
      textMessage('old-user', 'user', 'old question'),
      textMessage('old-assistant', 'assistant', 'old answer'),
      textMessage('new-user', 'user', 'new question'),
    ],
  }
}

function resumeError() {
  return Object.assign(
    new Error('Persistent ACP session could not be resumed'),
    { detailCode: 'SESSION_RESUME_REQUIRED' },
  )
}

function resumeFailure(): AcpRuntimeTurnResult {
  return {
    status: 'failed',
    error: {
      code: 'RUNTIME_ERROR',
      detailCode: 'SESSION_RESUME_REQUIRED',
      message: 'Persistent ACP session could not be resumed',
    },
  }
}

async function saveAgentRecord(
  fixture: Awaited<ReturnType<typeof runtimeFixture>>,
  conversationId: string,
  messages: AcpSessionRecord['messages'],
) {
  const timestamp = new Date(0).toISOString()
  const store = createFileSessionStore({ stateDir: fixture.stateDir })
  await store.save({
    schema: 'acpx.session.v1',
    acpxRecordId: `acp:${fixture.agent.id}:${conversationId}`,
    acpSessionId: 'saved-session',
    agentCommand: 'claude-agent-acp',
    cwd: fixture.stateDir,
    createdAt: timestamp,
    lastUsedAt: timestamp,
    lastSeq: 0,
    eventLog: {
      active_path: 'events.jsonl',
      segment_count: 0,
      max_segment_bytes: 1024,
      max_segments: 1,
    },
    messages,
    updated_at: timestamp,
    cumulative_token_usage: {},
    request_token_usage: {},
  })
  return store
}

interface RecordingAcpRuntimeOptions {
  turns?: AcpRuntimeEvent[][]
  results?: AcpRuntimeTurnResult[]
  ensureError?: Error
  rejectedModes?: string[]
  /**
   * Turns that stream their events and then stay busy until the turn's
   * signal aborts, ending as cancelled, like acpx after an ACP cancel.
   */
  holdUntilAborted?: number[]
  /** Turns, by index, that only start to answer once the promise resolves. */
  holdUntil?: Record<number, Promise<void>>
}

class RecordingAcpRuntime implements AcpRuntime {
  readonly ensureSessionCalls: AcpRuntimeEnsureInput[] = []
  readonly startTurnCalls: AcpRuntimeTurnInput[] = []
  readonly setModeCalls: string[] = []
  readonly setConfigOptionCalls: Array<{ key: string; value: string }> = []
  readonly cancelCalls: Array<string | undefined> = []
  readonly closeCalls: Array<{
    reason: string
    discardPersistentState?: boolean
  }> = []
  ensureSessionHook?: (input: AcpRuntimeEnsureInput) => Promise<void>
  setModeHook?: () => Promise<void>
  closeHook?: () => Promise<void>
  private turnIndex = 0

  constructor(private options: RecordingAcpRuntimeOptions = {}) {}

  async ensureSession(input: AcpRuntimeEnsureInput): Promise<AcpRuntimeHandle> {
    this.ensureSessionCalls.push(input)
    if (this.options.ensureError) throw this.options.ensureError
    await this.ensureSessionHook?.(input)
    return {
      sessionKey: input.sessionKey,
      backend: 'test',
      runtimeSessionName: input.sessionKey,
      cwd: input.cwd,
    }
  }

  startTurn(input: AcpRuntimeTurnInput): AcpRuntimeTurn {
    this.startTurnCalls.push(input)
    const turnIndex = this.turnIndex
    const events = this.options.turns?.[turnIndex] ?? []
    this.turnIndex += 1
    if (this.options.holdUntilAborted?.includes(turnIndex)) {
      const signal = input.signal
      const aborted = new Promise<void>((resolve) => {
        if (signal?.aborted) resolve()
        signal?.addEventListener('abort', () => resolve(), { once: true })
      })
      return {
        requestId: `request-${this.turnIndex}`,
        promptStarted: Promise.resolve(),
        events: (async function* () {
          yield* events
          await aborted
        })(),
        result: aborted.then(
          (): AcpRuntimeTurnResult => ({
            status: 'cancelled',
            stopReason: 'cancelled',
          }),
        ),
        cancel: async () => {},
        closeStream: async () => {},
      }
    }
    const held = this.options.holdUntil?.[turnIndex]
    return {
      requestId: `request-${this.turnIndex}`,
      promptStarted: Promise.resolve(),
      events: held
        ? (async function* () {
            await held
            yield* events
          })()
        : iterate(events),
      result: Promise.resolve(held).then(
        (): AcpRuntimeTurnResult =>
          this.options.results?.[turnIndex] ?? {
            status: 'completed',
            stopReason: 'end_turn',
          },
      ),
      cancel: async () => {},
      closeStream: async () => {},
    }
  }

  async *runTurn(input: AcpRuntimeTurnInput): AsyncIterable<AcpRuntimeEvent> {
    const turn = this.startTurn(input)
    yield* turn.events
  }

  async setMode(input: {
    handle: AcpRuntimeHandle
    mode: string
  }): Promise<void> {
    this.setModeCalls.push(input.mode)
    await this.setModeHook?.()
    if (this.options.rejectedModes?.includes(input.mode)) {
      throw new Error(`unsupported mode: ${input.mode}`)
    }
  }

  async setConfigOption(input: {
    handle: AcpRuntimeHandle
    key: string
    value: string
  }): Promise<void> {
    this.setConfigOptionCalls.push({ key: input.key, value: input.value })
  }

  async cancel(input: {
    handle: AcpRuntimeHandle
    reason?: string
  }): Promise<void> {
    this.cancelCalls.push(input.reason)
  }

  async close(input: {
    handle: AcpRuntimeHandle
    reason: string
    discardPersistentState?: boolean
  }): Promise<void> {
    this.closeCalls.push({
      reason: input.reason,
      discardPersistentState: input.discardPersistentState,
    })
    await this.closeHook?.()
  }
}

async function* iterate(
  events: AcpRuntimeEvent[],
): AsyncIterable<AcpRuntimeEvent> {
  yield* events
}

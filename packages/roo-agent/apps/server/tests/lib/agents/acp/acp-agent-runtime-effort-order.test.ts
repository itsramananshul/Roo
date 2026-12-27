import { afterEach, describe, expect, it } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createAcpxProvider } from '@roo/acpx-ai-provider'
import type {
  AcpRuntime,
  AcpRuntimeEnsureInput,
  AcpRuntimeEvent,
  AcpRuntimeHandle,
  AcpRuntimeTurn,
  AcpRuntimeTurnInput,
} from 'acpx/runtime'
import { AcpAgentRuntime } from '../../../../src/lib/agents/acp/acp-agent-runtime'
import type { AcpAgentDefinition } from '../../../../src/lib/agents/agent-types'

const MODELS: Record<string, string[]> = {
  alpha: ['low', 'medium', 'high'],
  beta: ['medium', 'high', 'max'],
}

class OpenCodeEffortRuntime implements AcpRuntime {
  readonly ranOn: string[] = []
  readonly calls: string[] = []
  private model = 'alpha'
  private effort = 'medium'

  async ensureSession(input: AcpRuntimeEnsureInput): Promise<AcpRuntimeHandle> {
    return {
      sessionKey: input.sessionKey,
      backend: 'test',
      runtimeSessionName: input.sessionKey,
      cwd: input.cwd,
    }
  }

  startTurn(_input: AcpRuntimeTurnInput): AcpRuntimeTurn {
    this.calls.push(`start:${this.model}/${this.effort}`)
    this.ranOn.push(`${this.model}/${this.effort}`)
    return {
      requestId: `request-${this.ranOn.length}`,
      promptStarted: Promise.resolve(),
      events: (async function* (): AsyncIterable<AcpRuntimeEvent> {
        yield { type: 'text_delta', text: 'ok', stream: 'output' }
      })(),
      result: Promise.resolve({ status: 'completed', stopReason: 'end_turn' }),
      cancel: async () => {},
      closeStream: async () => {},
    }
  }

  async *runTurn(input: AcpRuntimeTurnInput): AsyncIterable<AcpRuntimeEvent> {
    const turn = this.startTurn(input)
    yield* turn.events
  }

  async setMode(input: { handle: AcpRuntimeHandle; mode: string }) {
    this.calls.push(`mode:${input.mode}`)
  }

  async setConfigOption(input: {
    handle: AcpRuntimeHandle
    key: string
    value: string
  }) {
    this.calls.push(`${input.key}:${input.value}`)
    if (input.key !== 'effort') return
    if (!MODELS[this.model]?.includes(input.value)) {
      throw new Error(`effort not found: ${input.value}`)
    }
    this.effort = input.value
  }

  async setModel(input: { handle: AcpRuntimeHandle; model: string }) {
    this.calls.push(`model:${input.model}`)
    if (!MODELS[input.model]) throw new Error(`model not found: ${input.model}`)
    this.model = input.model
    // As OpenCode does when the model changes.
    this.effort = 'default'
  }

  async getStatus() {
    return {
      models: {
        currentModelId: this.model,
        availableModelIds: Object.keys(MODELS),
      },
    } as never
  }

  async cancel() {}
  async close() {
    // A fresh agent session starts at its own default.
    this.effort = 'medium'
  }
}

const cleanups: Array<() => unknown> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'roo-acp-effort-order-'))
  cleanups.push(() => rm(root, { recursive: true, force: true }))
  const runtime = new OpenCodeEffortRuntime()
  const acp = new AcpAgentRuntime({
    serverPort: 1,
    rooDir: root,
    stateDir: join(root, 'state'),
    createProvider: (settings) => createAcpxProvider({ ...settings, runtime }),
  })
  const agent: AcpAgentDefinition = {
    id: 'fake',
    name: 'Fake',
    type: 'custom',
    customConfig: { command: 'fake' },
    createdAt: 1,
    updatedAt: 1,
  }
  cleanups.push(() => acp.closeAllForAgent(agent.id))
  return { runtime, acp, agent }
}

describe('ACP model and reasoning effort settings', () => {
  it('sets the model before the effort when the model changes', async () => {
    const f = await fixture()
    await f.acp
      .stream({
        agent: { ...f.agent, modelId: 'alpha', reasoningEffort: 'high' },
        conversationId: 'c1',
        browserToolLeaseToken: 'lease',
        readOnly: false,
        messages: [
          { id: 'u1', role: 'user', parts: [{ type: 'text', text: 'hi' }] },
        ],
      })
      .then(async (stream) => {
        for await (const _chunk of stream) {
          // drain
        }
      })
    await f.acp
      .stream({
        agent: { ...f.agent, modelId: 'beta', reasoningEffort: 'high' },
        conversationId: 'c1',
        browserToolLeaseToken: 'lease',
        readOnly: false,
        messages: [
          { id: 'u1', role: 'user', parts: [{ type: 'text', text: 'hi' }] },
          {
            id: 'a1',
            role: 'assistant',
            parts: [{ type: 'text', text: 'ok' }],
          },
          { id: 'u2', role: 'user', parts: [{ type: 'text', text: 'again' }] },
        ],
      })
      .then(async (stream) => {
        for await (const _chunk of stream) {
          // drain
        }
      })
    expect(f.runtime.ranOn).toEqual(['alpha/high', 'beta/high'])
  })

  it('accepts an effort only the newly picked model supports on a warmed session', async () => {
    const f = await fixture()
    await f.acp.warm({
      agent: f.agent,
      conversationId: 'c2',
      browserToolLeaseToken: 'lease',
      readOnly: false,
    })
    const stream = await f.acp.stream({
      agent: { ...f.agent, modelId: 'beta', reasoningEffort: 'max' },
      conversationId: 'c2',
      browserToolLeaseToken: 'lease',
      readOnly: false,
      messages: [
        { id: 'u1', role: 'user', parts: [{ type: 'text', text: 'hi' }] },
      ],
    })
    for await (const _chunk of stream) {
      // drain
    }
    expect(f.runtime.ranOn).toEqual(['beta/max'])
  })

  it('returns to the agent default when the effort is cleared on a live session', async () => {
    const f = await fixture()
    const turn = async (agent: AcpAgentDefinition) => {
      const stream = await f.acp.stream({
        agent,
        conversationId: 'c3',
        browserToolLeaseToken: 'lease',
        readOnly: false,
        messages: [
          { id: 'u1', role: 'user', parts: [{ type: 'text', text: 'hi' }] },
        ],
      })
      for await (const _chunk of stream) {
        // drain
      }
    }
    await turn({ ...f.agent, modelId: 'alpha', reasoningEffort: 'high' })
    await turn({ ...f.agent, modelId: 'alpha' })
    expect(f.runtime.ranOn).toEqual(['alpha/high', 'alpha/medium'])
    expect(f.runtime.calls).not.toContain('effort:default')
  })
})

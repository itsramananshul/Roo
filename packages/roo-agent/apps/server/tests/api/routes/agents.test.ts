import { describe, expect, it, mock } from 'bun:test'
import { createAgentRoutes } from '../../../src/api/routes/agents'
import type { ServerAcpxProbeResult } from '../../../src/api/services/acpx-probe/probeAgent'
import type { AcpAgentDefinition } from '../../../src/lib/agents/agent-types'
import type {
  AcpAgentStore,
  CreateAcpAgentInput,
  UpdateAcpAgentInput,
} from '../../../src/lib/agents/storage/acp-agent-store'

const AGENT_ID = '00000000-0000-4000-8000-000000000001'

function jsonRequest(body: unknown, method = 'POST', path = '/') {
  return {
    path,
    init: {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    },
  }
}

describe('ACP agent routes', () => {
  it('creates and lists minimal ACP agents', async () => {
    const store = new MemoryAcpAgentStore()
    const routes = createAgentRoutes({ store })
    const createResponse = await routes.request('/', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Review agent',
        type: 'codex',
        modelId: 'gpt-5.5',
      }),
    })

    expect(createResponse.status).toBe(201)
    expect(await createResponse.json()).toMatchObject({
      agent: {
        id: AGENT_ID,
        name: 'Review agent',
        type: 'codex',
        modelId: 'gpt-5.5',
      },
    })

    const listResponse = await routes.request('/')
    expect(await listResponse.json()).toMatchObject({
      agents: [{ id: AGENT_ID, type: 'codex' }],
    })
  })

  it('rejects legacy harness and custom ACP fields', async () => {
    const routes = createAgentRoutes({ store: new MemoryAcpAgentStore() })
    const response = await routes.request('/', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Legacy agent',
        adapter: 'codex',
        permissionMode: 'approve-all',
        sessionKey: 'main',
        type: 'acp-custom',
      }),
    })

    expect(response.status).toBe(400)
  })

  it('creates a custom agent with a launch command', async () => {
    const routes = createAgentRoutes({ store: new MemoryAcpAgentStore() })
    const { path, init } = jsonRequest({
      name: 'My Agent',
      type: 'custom',
      customConfig: { command: 'npx -y @scope/my-agent-acp' },
    })
    const response = await routes.request(path, init)

    expect(response.status).toBe(201)
    expect(await response.json()).toMatchObject({
      agent: {
        type: 'custom',
        customConfig: { command: 'npx -y @scope/my-agent-acp' },
      },
    })
  })

  it('rejects a custom agent without config', async () => {
    const routes = createAgentRoutes({ store: new MemoryAcpAgentStore() })
    const { path, init } = jsonRequest({ name: 'No command', type: 'custom' })
    expect((await routes.request(path, init)).status).toBe(400)
  })

  it('rejects customConfig on a built-in agent', async () => {
    const routes = createAgentRoutes({ store: new MemoryAcpAgentStore() })
    const { path, init } = jsonRequest({
      name: 'Claude',
      type: 'claude',
      customConfig: { command: 'nope' },
    })
    expect((await routes.request(path, init)).status).toBe(400)
  })

  it('updates a custom agent command and refreshes its sessions', async () => {
    const store = new MemoryAcpAgentStore()
    const onUpdate = mock(async () => {})
    await store.create({
      name: 'My Agent',
      type: 'custom',
      customConfig: { command: 'old-cmd' },
    })
    const routes = createAgentRoutes({ store, onUpdate })
    const { path, init } = jsonRequest(
      { customConfig: { command: 'new-cmd --stdio' } },
      'PUT',
      `/${AGENT_ID}`,
    )
    const response = await routes.request(path, init)

    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({
      agent: { customConfig: { command: 'new-cmd --stdio' } },
    })
    expect(onUpdate).toHaveBeenCalledWith(AGENT_ID)
  })

  it('leaves the sessions alone when only the name or icon changes', async () => {
    const store = new MemoryAcpAgentStore()
    const onUpdate = mock(async () => {})
    await store.create({
      name: 'My Agent',
      type: 'custom',
      modelId: 'model-1',
      customConfig: { command: 'my-cmd', env: { A: '1' }, icon: 'gemini' },
    })
    const routes = createAgentRoutes({ store, onUpdate })
    const save = async (body: Record<string, unknown>) => {
      const { path, init } = jsonRequest(body, 'PUT', `/${AGENT_ID}`)
      expect((await routes.request(path, init)).status).toBe(200)
    }

    await save({ name: 'Renamed' })
    // The settings form sends the whole agent, whatever was changed.
    await save({
      name: 'Renamed again',
      customConfig: { command: 'my-cmd', env: { A: '1' }, icon: 'qwen' },
    })
    expect(onUpdate).not.toHaveBeenCalled()

    await save({ modelId: null })
    expect(onUpdate).toHaveBeenCalledTimes(1)
    await save({ customConfig: { command: 'my-cmd', env: { A: '2' } } })
    expect(onUpdate).toHaveBeenCalledTimes(2)
  })

  it('returns 404 updating an unknown agent', async () => {
    const routes = createAgentRoutes({ store: new MemoryAcpAgentStore() })
    const { path, init } = jsonRequest(
      { name: 'x' },
      'PUT',
      '/00000000-0000-4000-8000-000000000099',
    )
    expect((await routes.request(path, init)).status).toBe(404)
  })

  it('deletes the agent', async () => {
    const store = new MemoryAcpAgentStore()
    const onDelete = mock(async () => {})
    await store.create({ name: 'Claude', type: 'claude' })
    const routes = createAgentRoutes({ store, onDelete })
    expect(
      (await routes.request(`/${AGENT_ID}`, { method: 'DELETE' })).status,
    ).toBe(200)
    expect((await routes.request(`/${AGENT_ID}`)).status).toBe(404)
    expect(onDelete).toHaveBeenCalledWith(AGENT_ID)
  })

  it('probes an agent models once and serves the cached list', async () => {
    const store = new MemoryAcpAgentStore()
    await store.create({
      name: 'Codex',
      type: 'codex',
      workingDirectory: '/tmp/work',
    })
    const probe = mock(async () => probeResult(['gpt-5.5', 'gpt-5.4-mini']))
    const routes = createAgentRoutes({ store, probe })

    const first = await routes.request(`/${AGENT_ID}/models`)
    expect(first.status).toBe(200)
    expect(await first.json()).toMatchObject({
      models: [{ id: 'gpt-5.5' }, { id: 'gpt-5.4-mini' }],
      cached: false,
    })
    expect(probe).toHaveBeenCalledWith({
      type: 'codex',
      command: undefined,
      env: undefined,
      cwd: '/tmp/work',
      signal: expect.any(AbortSignal),
    })

    const second = await routes.request(`/${AGENT_ID}/models`)
    expect(await second.json()).toMatchObject({ cached: true })
    expect(probe).toHaveBeenCalledTimes(1)
  })

  it('stops the probe when the request is aborted and does not cache it', async () => {
    const store = new MemoryAcpAgentStore()
    await store.create({ name: 'Codex', type: 'codex' })
    const seen: AbortSignal[] = []
    const probe = mock(
      async (input: {
        signal?: AbortSignal
      }): Promise<ServerAcpxProbeResult> => {
        if (!input.signal) return probeResult(['never'])
        seen.push(input.signal)
        // A hung adapter: only the request signal ends it.
        await new Promise<void>((resolve) =>
          input.signal?.addEventListener('abort', () => resolve(), {
            once: true,
          }),
        )
        return {
          ...probeResult([]),
          error: { code: 'cancelled', message: 'The probe was cancelled.' },
        }
      },
    )
    const routes = createAgentRoutes({ store, probe })

    const controller = new AbortController()
    const pending = routes.request(`/${AGENT_ID}/models`, {
      signal: controller.signal,
    })
    while (seen.length === 0) await new Promise((r) => setTimeout(r, 5))
    controller.abort()
    await pending.catch(() => undefined)
    expect(seen[0]?.aborted).toBe(true)

    const again = new AbortController()
    const next = routes.request(`/${AGENT_ID}/models`, {
      signal: again.signal,
    })
    while (seen.length < 2) await new Promise((r) => setTimeout(r, 5))
    again.abort()
    await next.catch(() => undefined)
    expect(probe).toHaveBeenCalledTimes(2)
  })

  it('probes again after the agent settings change', async () => {
    const store = new MemoryAcpAgentStore()
    await store.create({ name: 'Codex', type: 'codex' })
    const probe = mock(async () => probeResult(['gpt-5.5']))
    const routes = createAgentRoutes({ store, probe })

    await routes.request(`/${AGENT_ID}/models`)
    await store.update(AGENT_ID, { modelId: 'gpt-5.5' })
    await routes.request(`/${AGENT_ID}/models`)

    expect(probe).toHaveBeenCalledTimes(2)
  })

  it('returns 404 for models of an unknown agent', async () => {
    const routes = createAgentRoutes({ store: new MemoryAcpAgentStore() })
    expect(
      (await routes.request('/00000000-0000-4000-8000-000000000099/models'))
        .status,
    ).toBe(404)
  })
})

function probeResult(modelIds: string[]): ServerAcpxProbeResult {
  return {
    models: modelIds.map((id) => ({ id })),
    reasoning: null,
    supportsConfigOption: true,
    agentInfo: null,
    protocolVersion: 1,
  }
}

class MemoryAcpAgentStore implements AcpAgentStore {
  private agent: AcpAgentDefinition | null = null

  async list(): Promise<AcpAgentDefinition[]> {
    return this.agent ? [this.agent] : []
  }

  async get(id: string): Promise<AcpAgentDefinition | null> {
    return this.agent?.id === id ? this.agent : null
  }

  async create(input: CreateAcpAgentInput): Promise<AcpAgentDefinition> {
    this.agent = {
      id: AGENT_ID,
      name: input.name,
      type: input.type,
      modelId: input.modelId,
      reasoningEffort: input.reasoningEffort,
      workingDirectory: input.workingDirectory,
      customConfig: input.customConfig,
      createdAt: 1,
      updatedAt: 1,
    }
    return this.agent
  }

  async update(
    id: string,
    input: UpdateAcpAgentInput,
  ): Promise<AcpAgentDefinition | null> {
    if (this.agent?.id !== id) return null
    this.agent = {
      ...this.agent,
      ...(input.name === undefined ? {} : { name: input.name }),
      ...(input.modelId === undefined
        ? {}
        : { modelId: input.modelId ?? undefined }),
      ...(input.customConfig === undefined
        ? {}
        : { customConfig: input.customConfig }),
      updatedAt: 2,
    }
    return this.agent
  }

  async delete(id: string): Promise<boolean> {
    if (this.agent?.id !== id) return false
    this.agent = null
    return true
  }
}

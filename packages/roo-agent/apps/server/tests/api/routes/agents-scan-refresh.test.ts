import { describe, expect, it, mock } from 'bun:test'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createAgentRoutes } from '../../../src/api/routes/agents'
import { createProviderModelRoutes } from '../../../src/api/routes/provider-models'
import type {
  ServerAcpxProbeInput,
  ServerAcpxProbeResult,
} from '../../../src/api/services/acpx-probe/probeAgent'
import type { AcpAgentDefinition } from '../../../src/lib/agents/agent-types'
import type { DetectedCli } from '../../../src/lib/agents/discovery/scan-acp-clis'
import type {
  CreateAcpAgentInput,
  UpdateAcpAgentInput,
} from '../../../src/lib/agents/storage/acp-agent-store'
import {
  FileRemovedAcpAgentsStore,
  type RemovedAcpAgentsStore,
} from '../../../src/lib/agents/storage/removed-acp-agents'

class MemoryStore {
  agents: AcpAgentDefinition[] = []
  async list() {
    return [...this.agents]
  }
  async get(id: string) {
    return this.agents.find((agent) => agent.id === id) ?? null
  }
  async create(input: CreateAcpAgentInput) {
    const agent: AcpAgentDefinition = {
      id: crypto.randomUUID(),
      ...input,
      createdAt: 1,
      updatedAt: 1,
    }
    this.agents.push(agent)
    return agent
  }
  async update(_id: string, _input: UpdateAcpAgentInput) {
    throw new Error('scan and refresh must never update an agent')
  }
  async delete(_id: string): Promise<boolean> {
    throw new Error('scan and refresh must never delete an agent')
  }
}

class DeletableMemoryStore extends MemoryStore {
  override async delete(id: string): Promise<boolean> {
    const index = this.agents.findIndex((agent) => agent.id === id)
    if (index < 0) return false
    this.agents.splice(index, 1)
    return true
  }
}

class MemoryRemovedAgents implements RemovedAcpAgentsStore {
  saved: string[] = []
  async kinds() {
    return [...this.saved]
  }
  async add(kinds: readonly string[]) {
    this.saved.push(...kinds)
  }
}

function probeResult(models: string[], error?: string): ServerAcpxProbeResult {
  return {
    models: models.map((id) => ({ id })),
    reasoning: null,
    supportsConfigOption: true,
    agentInfo: null,
    protocolVersion: 1,
    ...(error ? { error: { code: 'spawn_failed', message: error } } : {}),
  }
}

const post = { method: 'POST' }

describe('POST /agents/scan', () => {
  const detected: DetectedCli[] = [
    {
      kind: 'codex',
      name: 'Codex',
      path: '/bin/codex',
      version: 'codex-cli 1.0',
      launch: { agentType: 'codex' },
    },
    {
      kind: 'gemini',
      name: 'Gemini CLI',
      path: '/bin/gemini',
      version: '0.9',
      launch: { agentType: 'custom', command: 'gemini --acp' },
    },
  ]

  it('returns found and added, and a second scan adds nothing', async () => {
    const store = new MemoryStore()
    await store.create({ name: 'Codex', type: 'codex', modelId: 'gpt-5' })
    const detectClis = mock(async () => detected)
    const routes = createAgentRoutes({ store, detectClis })

    const response = await routes.request('/scan', post)
    expect(response.status).toBe(200)
    const body = await response.json()
    expect(body.found).toEqual([
      expect.objectContaining({
        kind: 'codex',
        name: 'Codex',
        path: '/bin/codex',
        version: 'codex-cli 1.0',
        alreadyConfigured: true,
      }),
      expect.objectContaining({ kind: 'gemini', alreadyConfigured: false }),
    ])
    expect(body.added).toEqual([
      expect.objectContaining({ kind: 'gemini', name: 'Gemini CLI' }),
    ])
    expect(store.agents[0]).toMatchObject({ type: 'codex', modelId: 'gpt-5' })

    const again = await (await routes.request('/scan', post)).json()
    expect(again.added).toEqual([])
    expect(store.agents).toHaveLength(2)
  })

  it('shares one run between concurrent scans', async () => {
    const store = new MemoryStore()
    const detectClis = mock(async () => detected)
    const routes = createAgentRoutes({ store, detectClis })
    await Promise.all([
      routes.request('/scan', post),
      routes.request('/scan', post),
    ])
    expect(detectClis).toHaveBeenCalledTimes(1)
    expect(store.agents).toHaveLength(2)
  })

  it('does not add back an agent the user deleted, but still adds by hand', async () => {
    const store = new DeletableMemoryStore()
    const removedAgents = new MemoryRemovedAgents()
    const claude: DetectedCli = {
      kind: 'claude',
      name: 'Claude Code',
      path: '/bin/claude',
      version: '1.0.0',
      launch: { agentType: 'claude' },
    }
    const routes = createAgentRoutes({
      store,
      removedAgents,
      detectClis: async () => [claude],
    })
    const agent = await store.create({ name: 'Claude Code', type: 'claude' })

    expect(
      (await routes.request(`/${agent.id}`, { method: 'DELETE' })).status,
    ).toBe(200)
    expect(store.agents).toHaveLength(0)

    const scan = await (await routes.request('/scan', post)).json()
    expect(scan.added).toEqual([])
    expect(scan.found).toEqual([
      expect.objectContaining({ kind: 'claude', removedByUser: true }),
    ])
    expect(store.agents).toHaveLength(0)

    const manual = await routes.request('/', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Claude Code', type: 'claude' }),
    })
    expect(manual.status).toBe(201)
    expect(store.agents).toHaveLength(1)
  })

  it('does not add back an agent deleted while the scan runs', async () => {
    const store = new DeletableMemoryStore()
    const agent = await store.create({ name: 'Codex', type: 'codex' })
    const detecting = Promise.withResolvers<DetectedCli[]>()
    const routes = createAgentRoutes({
      store,
      removedAgents: new MemoryRemovedAgents(),
      detectClis: () => detecting.promise,
    })
    const scan = routes.request('/scan', post)
    await Bun.sleep(5)
    await routes.request(`/${agent.id}`, { method: 'DELETE' })
    detecting.resolve([
      {
        kind: 'codex',
        name: 'Codex',
        path: '/bin/codex',
        version: '1.0.0',
        launch: { agentType: 'codex' },
      },
    ])
    expect((await (await scan).json()).added).toEqual([])
    expect(store.agents).toEqual([])
  })

  it('remembers a deleted agent across restarts, without its command', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'removed-agents-'))
    try {
      const store = new DeletableMemoryStore()
      const routes = () =>
        createAgentRoutes({
          store,
          removedAgents: new FileRemovedAcpAgentsStore(dir),
          detectClis: async () => [detected[1] as DetectedCli],
        })
      const agent = await store.create({
        name: 'My Gemini',
        type: 'custom',
        customConfig: { command: 'env TOKEN=made-up gemini --acp' },
      })
      await routes().request(`/${agent.id}`, { method: 'DELETE' })

      const scan = await (await routes().request('/scan', post)).json()
      expect(scan.added).toEqual([])
      const files = await readdir(dir)
      expect(files).toHaveLength(1)
      expect(await Bun.file(join(dir, files[0] ?? '')).text()).toBe(
        '["gemini"]\n',
      )
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('does not add back a deleted custom agent for the same CLI', async () => {
    const store = new DeletableMemoryStore()
    const removedAgents = new MemoryRemovedAgents()
    const routes = createAgentRoutes({
      store,
      removedAgents,
      detectClis: async () => [detected[1] as DetectedCli],
    })
    const agent = await store.create({
      name: 'Gemini CLI',
      type: 'custom',
      customConfig: { command: 'gemini --acp', icon: 'gemini' },
    })

    await routes.request(`/${agent.id}`, { method: 'DELETE' })
    const scan = await (await routes.request('/scan', post)).json()
    expect(scan.added).toEqual([])
    expect(scan.found[0]).toMatchObject({ kind: 'gemini', removedByUser: true })
    expect(store.agents).toHaveLength(0)
  })
})

describe('POST /agents/models/refresh', () => {
  it('drops cached lists, re-probes every agent and reports each', async () => {
    const store = new MemoryStore()
    const good = await store.create({
      name: 'Claude',
      type: 'claude',
      modelId: 'old-model',
    })
    const broken = await store.create({
      name: 'Broken',
      type: 'custom',
      customConfig: { command: 'missing-cli acp' },
    })
    let generation = 1
    const probe = mock(async (input: ServerAcpxProbeInput) => {
      if (input.command === 'missing-cli acp') {
        return probeResult([], 'spawn missing-cli ENOENT')
      }
      return probeResult(
        generation === 1 ? ['old-model', 'a'] : ['new-model', 'b', 'c'],
      )
    })
    const routes = createAgentRoutes({ store, probe })

    // Prime the per-agent cache.
    const before = await (await routes.request(`/${good.id}/models`)).json()
    expect(before.models.map((m: { id: string }) => m.id)).toContain(
      'old-model',
    )

    generation = 2
    const refresh = await routes.request('/models/refresh', post)
    expect(refresh.status).toBe(200)
    const { agents } = await refresh.json()
    expect(agents).toEqual([
      expect.objectContaining({
        agentId: good.id,
        status: 'refreshed',
        modelCount: 3,
        selectedModelId: 'old-model',
        selectedModelListed: false,
      }),
      expect.objectContaining({
        agentId: broken.id,
        status: 'failed',
        error: 'spawn missing-cli ENOENT',
      }),
    ])
    // The saved model is reported on, never changed.
    expect(store.agents[0]?.modelId).toBe('old-model')

    // The picker now reads the refreshed list from cache.
    const after = await (await routes.request(`/${good.id}/models`)).json()
    expect(after.cached).toBe(true)
    expect(after.models.map((m: { id: string }) => m.id)).toEqual([
      'new-model',
      'b',
      'c',
    ])
  })

  it('keeps going when a probe throws', async () => {
    const store = new MemoryStore()
    await store.create({ name: 'A', type: 'claude' })
    await store.create({ name: 'B', type: 'codex' })
    const probe = mock(async (input: ServerAcpxProbeInput) => {
      if (input.type === 'claude') throw new Error('adapter crashed')
      return probeResult(['x'])
    })
    const routes = createAgentRoutes({ store, probe })
    const { agents } = await (
      await routes.request('/models/refresh', post)
    ).json()
    expect(agents.map((item: { status: string }) => item.status)).toEqual([
      'failed',
      'refreshed',
    ])
  })
})

describe('provider model routes', () => {
  const rows = [
    { id: 'p1', name: 'OpenAI', type: 'openai', modelId: 'gpt-old' },
    { id: 'p2', name: 'Local', type: 'ollama', modelId: 'llama' },
    { id: 'p3', name: 'ChatGPT', type: 'chatgpt-pro', modelId: 'gpt-5' },
  ]
  const store = {
    listLlm: async () => rows as never,
    getWithCredentials: async (id: string) =>
      (rows.find((row) => row.id === id) ?? null) as never,
  }

  it('refreshes each provider, reports failures and serves the status', async () => {
    const routes = createProviderModelRoutes({
      store,
      fetchModels: async (provider) => {
        if (provider.type === 'ollama') throw new Error('connection refused')
        if (provider.type === 'chatgpt-pro') {
          return { status: 'catalog', reason: 'none' }
        }
        return { status: 'refreshed', modelIds: ['gpt-new', 'gpt-mini'] }
      },
    })

    expect(await (await routes.request('/status')).json()).toEqual({
      providers: [],
    })

    const { providers } = await (await routes.request('/refresh', post)).json()
    expect(providers).toEqual([
      expect.objectContaining({
        providerId: 'p1',
        status: 'refreshed',
        modelCount: 2,
        selectedModelId: 'gpt-old',
        selectedModelListed: false,
      }),
      expect.objectContaining({
        providerId: 'p2',
        status: 'failed',
        error: 'connection refused',
      }),
      expect.objectContaining({ providerId: 'p3', status: 'catalog' }),
    ])

    const status = await (await routes.request('/status')).json()
    expect(status.providers).toHaveLength(3)
  })
})

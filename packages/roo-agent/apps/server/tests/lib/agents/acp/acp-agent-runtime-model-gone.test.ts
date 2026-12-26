/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

/**
 * A chat whose model the agent no longer offers must say so.
 *
 * These run the real AcpAgentRuntime and the real acpx runtime against a real
 * process. Before the fix a new chat blamed the agent's start, and a saved chat
 * after a restart only said that the agent failed to respond.
 */

import { afterEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createAcpxProvider } from '@roo/acpx-ai-provider'
import { AcpAgentRuntime } from '../../../../src/lib/agents/acp/acp-agent-runtime'
import type { AcpAgentDefinition } from '../../../../src/lib/agents/agent-types'

const MESSAGE =
  'The agent could not switch to the model "gone-model". Pick another model, or choose Agent default.'

/** Offers the models in MODELS (none at all when empty) and refuses others. */
const AGENT = `
const models = (process.env.MODELS || '').split(',').filter(Boolean)
let current = models[0]
const say = (m) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\\n')
const options = () => models.length === 0 ? {} : { configOptions: [{
  id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: current,
  options: models.map((value) => ({ value, name: value })),
}] }
for await (const line of require('node:readline').createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line)
  if (id === undefined) continue
  if (method === 'initialize') {
    say({ id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } })
  } else if (method === 'session/new') {
    say({ id, result: { sessionId: 'session-' + process.pid, ...options() } })
  } else if (method === 'session/load') {
    say({ id, result: options() })
  } else if (method === 'session/set_config_option' && !models.includes(params.value)) {
    say({ id, error: { code: Number(process.env.REFUSAL_CODE), message: 'Invalid value' } })
  } else if (method === 'session/set_config_option') {
    current = params.value
    say({ id, result: options() })
  } else if (method === 'session/prompt') {
    say({ method: 'session/update', params: { sessionId: params.sessionId, update: {
      sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ran on ' + current },
    } } })
    say({ id, result: { stopReason: 'end_turn' } })
  } else {
    say({ id, result: {} })
  }
}
`

const cleanups: Array<() => unknown> = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'roo-model-gone-'))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

/** One launch of Roo. Using the same `dir` again is a restart of Roo. */
function launch(dir: string, env: Record<string, string>, script = 'agent.js') {
  writeFileSync(join(dir, script), AGENT)
  const runtime = new AcpAgentRuntime({
    serverPort: 1,
    rooDir: dir,
    stateDir: join(dir, 'state'),
    createProvider: (settings) =>
      createAcpxProvider({
        ...settings,
        agentRegistryOverrides: {
          [settings.agent]: [process.execPath, join(dir, script)],
        },
        agentProcessEnv: { REFUSAL_CODE: '-32602', ...env },
      }),
  })
  const agent: AcpAgentDefinition = {
    id: 'fake',
    name: 'Fake',
    type: 'custom',
    customConfig: { command: 'fake' },
    createdAt: 1,
    updatedAt: 1,
  }
  cleanups.push(() => runtime.closeAllForAgent(agent.id))
  /** What the user reads: the reply, or the error in its place. */
  const send = async (modelId?: string): Promise<string> => {
    try {
      const stream = await runtime.stream({
        agent: { ...agent, modelId },
        conversationId: 'c1',
        browserToolLeaseToken: 'lease',
        readOnly: false,
        messages: [
          { id: 'u1', role: 'user', parts: [{ type: 'text', text: 'hi' }] },
        ],
      })
      let said = ''
      for await (const chunk of stream) {
        if (chunk.type === 'text-delta') said += chunk.delta
        if (chunk.type === 'error') said += chunk.errorText
      }
      return said
    } catch (error) {
      return (error as Error).message
    }
  }
  return { send, close: () => runtime.closeAllForAgent(agent.id) }
}

describe('a model the agent no longer offers', () => {
  it('is named in a new chat, which works again on the default', async () => {
    const { send } = launch(tempDir(), { MODELS: 'default-model,big-model' })
    expect(await send('gone-model')).toBe(MESSAGE)
    expect(await send()).toBe('ran on default-model')
  }, 30_000)

  it('is named in a new chat when the agent offers no models at all', async () => {
    const { send } = launch(tempDir(), {})
    expect(await send('gone-model')).toBe(MESSAGE)
  }, 30_000)

  // acpx leaves it to Claude Code to refuse a model that is not on its list.
  it.each(['-32602', '-32000'])(
    'is named when Claude Code refuses it with %s',
    async (code) => {
      const { send } = launch(
        tempDir(),
        { MODELS: 'default-model', REFUSAL_CODE: code },
        'claude-agent-acp.js',
      )
      expect(await send('gone-model')).toBe(MESSAGE)
    },
    30_000,
  )

  it('is named in a saved chat after Roo restarts', async () => {
    const dir = tempDir()
    const before = launch(dir, { MODELS: 'default-model,gone-model' })
    expect(await before.send('gone-model')).toBe('ran on gone-model')
    await before.close()
    const after = launch(dir, { MODELS: 'default-model' })
    expect(await after.send('gone-model')).toBe(MESSAGE)
    expect(await after.send()).toBe('ran on default-model')
  }, 30_000)
})

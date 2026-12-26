/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

/**
 * Continues a chat with earlier messages through the real AcpAgentRuntime (and
 * the real acpx runtime) against fake-acp-agent.ts. The first message is
 * stopped before its prompt reaches the agent, then a second one is sent.
 * Prints the text of every prompt the agent received as one JSON line.
 *
 * It runs as its own process because other test files replace `acpx/runtime`
 * with `mock.module`, which applies to every file in the same `bun test` run.
 */

import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createAcpxProvider } from '@roo/acpx-ai-provider'
import type { UIMessage } from 'ai'
import { AcpAgentRuntime } from '../../../../../src/lib/agents/acp/acp-agent-runtime'
import type { AcpAgentDefinition } from '../../../../../src/lib/agents/agent-types'

const dir = mkdtempSync(join(tmpdir(), 'roo-acp-unsent-'))
const log = join(dir, 'agent.log')
const runtime = new AcpAgentRuntime({
  serverPort: 1,
  rooDir: dir,
  stateDir: join(dir, 'state'),
  createProvider: (settings) =>
    createAcpxProvider({
      ...settings,
      agentRegistryOverrides: {
        [settings.agent]: [
          'env',
          'FAKE_ACP_SCENARIO=reply',
          `FAKE_ACP_LOG=${log}`,
          process.execPath,
          join(import.meta.dir, 'fake-acp-agent.ts'),
        ],
      },
    }),
})
const agent: AcpAgentDefinition = {
  id: 'fake',
  name: 'Fake',
  type: 'custom',
  customConfig: { command: 'fake' },
  createdAt: 1,
  updatedAt: 1,
} as AcpAgentDefinition

function message(role: UIMessage['role'], text: string): UIMessage {
  return { id: crypto.randomUUID(), role, parts: [{ type: 'text', text }] }
}

const history = [
  message('user', 'My dog is called Biscuit.'),
  message('assistant', 'Nice name.'),
]

async function send(text: string, stop: boolean): Promise<string[]> {
  const controller = new AbortController()
  const stream = await runtime.stream({
    agent,
    conversationId: 'c1',
    browserToolLeaseToken: 'lease',
    readOnly: false,
    messages: [...history, message('user', text)],
    abortSignal: controller.signal,
  })
  if (stop) controller.abort()
  const chunks: string[] = []
  for await (const chunk of stream) chunks.push(chunk.type)
  return chunks
}

const stopped = await send('Hello', true)
await send('What is my dog called?', false)
await runtime.closeAllForAgent(agent.id)

const prompts = (existsSync(log) ? readFileSync(log, 'utf8') : '')
  .split('\n')
  .filter(Boolean)
  .map((line) => JSON.parse(line) as { method: string; promptText?: string })
  .filter((request) => request.method === 'session/prompt')
  .map((request) => request.promptText ?? '')
rmSync(dir, { recursive: true, force: true })
process.stdout.write(`${JSON.stringify({ stopped, prompts })}\n`)
process.exit(0)

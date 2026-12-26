/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

/**
 * Continues a chat with earlier messages through the real AcpAgentRuntime (and
 * the real acpx runtime) against fake-acp-agent.ts, and prints what each turn
 * showed and the text of every prompt the agent received as one JSON line.
 *
 * It runs as its own process because other test files replace `acpx/runtime`
 * with `mock.module`, which applies to every file in the same `bun test` run.
 *
 * Usage: bun failed-prompt-probe.ts <scenario> <message>...
 * A message `restart` replaces the runtime, as restarting Roo does, and
 * `long:N` sends N characters.
 */

import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createAcpxProvider } from '@roo/acpx-ai-provider'
import { readUIMessageStream, type UIMessage } from 'ai'
import { AcpAgentRuntime } from '../../../../../src/lib/agents/acp/acp-agent-runtime'
import type { AcpAgentDefinition } from '../../../../../src/lib/agents/agent-types'

const [scenario, ...texts] = process.argv.slice(2)
const dir = mkdtempSync(join(tmpdir(), 'roo-acp-failed-'))
const log = join(dir, 'agent.log')
const createRuntime = () =>
  new AcpAgentRuntime({
    serverPort: 1,
    rooDir: dir,
    stateDir: join(dir, 'state'),
    createProvider: (settings) =>
      createAcpxProvider({
        ...settings,
        agentRegistryOverrides: {
          [settings.agent]: [
            'env',
            `FAKE_ACP_SCENARIO=${scenario}`,
            `FAKE_ACP_LOG=${log}`,
            process.execPath,
            join(import.meta.dir, 'fake-acp-agent.ts'),
          ],
        },
      }),
  })
const agent = {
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

// Grows like the chat the server keeps: a failed message stays in it.
const chat = [
  message('user', 'My dog is called Biscuit.'),
  message('assistant', 'Nice name.'),
]
const turns: string[] = []
let runtime = createRuntime()
for (const text of texts) {
  if (text === 'restart') {
    await runtime.closeAllForAgent(agent.id)
    runtime = createRuntime()
    continue
  }
  const length = Number(text.split('long:')[1] ?? 0)
  chat.push(message('user', length ? 'x'.repeat(length) : text))
  const stream = await runtime.stream({
    agent,
    conversationId: 'c1',
    browserToolLeaseToken: 'lease',
    readOnly: false,
    messages: [...chat],
  })
  let failed = false
  let reply: UIMessage | undefined
  for await (const update of readUIMessageStream({
    stream,
    onError: () => {
      failed = true
    },
  })) {
    reply = update
  }
  turns.push(failed ? 'failed' : 'answered')
  if (reply?.parts.length) chat.push(reply)
}
await runtime.closeAllForAgent(agent.id)

const requests = readFileSync(log, 'utf8')
  .split('\n')
  .filter(Boolean)
  .map((line) => JSON.parse(line) as { method: string; promptText?: string })
const prompts = requests
  .filter((request) => request.method === 'session/prompt')
  .map((request) => request.promptText ?? '')
const sessions = requests.filter(
  (request) => request.method === 'session/new',
).length
rmSync(dir, { recursive: true, force: true })
process.stdout.write(`${JSON.stringify({ turns, prompts, sessions })}\n`)
process.exit(0)

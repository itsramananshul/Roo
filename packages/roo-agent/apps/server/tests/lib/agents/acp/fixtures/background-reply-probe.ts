/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

/**
 * Runs ACP turns against fake-acp-agent.ts, whose first turn ends before the
 * agent has said everything, and prints what each turn and the background
 * replies said as one JSON line. PROBE_THEN: `wait`, `next` (send a second
 * message while the late answer is being written) or `delete` (the chat).
 * PROBE_LATE replaces how the first turn's late answer is written (see
 * `late-reply` in fake-acp-agent.ts).
 */

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createAcpxProvider } from '@roo/acpx-ai-provider'
import { readUIMessageStream, type UIMessage } from 'ai'
import {
  AcpAgentRuntime,
  type AcpAgentStreamInput,
} from '../../../../../src/lib/agents/acp/acp-agent-runtime'
import type { AcpBackgroundReply } from '../../../../../src/lib/agents/acp/background-replies'
import type { AcpAgentDefinition } from '../../../../../src/lib/agents/agent-types'

const dir = mkdtempSync(join(tmpdir(), 'roo-acp-bg-reply-'))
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
          `FAKE_ACP_SCENARIO=late-reply:${process.env.PROBE_LATE ?? '1300:6'},reply`,
          process.execPath,
          join(import.meta.dir, 'fake-acp-agent.ts'),
        ],
      },
    }),
})
const replies: AcpBackgroundReply[] = []
runtime.subscribeBackgroundReplies((reply) => {
  replies.push(reply)
})
const agent = {
  id: 'fake',
  name: 'Fake',
  type: 'custom',
  customConfig: { command: 'fake' },
  createdAt: 1,
  updatedAt: 1,
} as AcpAgentDefinition
const message = (role: UIMessage['role'], text: string): UIMessage => ({
  id: crypto.randomUUID(),
  role,
  parts: [{ type: 'text', text }],
})
async function turn(...messages: UIMessage[]): Promise<string | undefined> {
  const input: AcpAgentStreamInput = {
    agent,
    conversationId: 'c1',
    browserToolLeaseToken: 'lease',
    readOnly: false,
    messages,
  }
  const stream = await runtime.stream(input)
  let reply: UIMessage | undefined
  for await (const update of readUIMessageStream({ stream })) reply = update
  return reply?.parts
    .flatMap((part) => (part.type === 'text' ? [part.text] : []))
    .join('')
}

const start = message('user', 'start the background task')
const turns = [await turn(start)]
if (process.env.PROBE_THEN === 'next') {
  await Bun.sleep(1_200)
  turns.push(await turn(start, message('user', 'how is it going?')))
}
if (process.env.PROBE_THEN === 'delete') {
  await Bun.sleep(1_200)
  await runtime.deleteConversation('c1')
}
await Bun.sleep(4_500)
await runtime.closeAllForAgent(agent.id)
rmSync(dir, { recursive: true, force: true })
process.stdout.write(`${JSON.stringify({ turns, replies })}\n`)
process.exit(0)

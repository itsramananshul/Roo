/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

/**
 * Runs one real ACP turn against fake-acp-agent.ts, whose turn ends before
 * its background reply arrives, and prints the turn text and the background
 * replies the runtime reported as one JSON line.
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
          'FAKE_ACP_SCENARIO=late-reply:1200',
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
const input: AcpAgentStreamInput = {
  agent,
  conversationId: 'c1',
  browserToolLeaseToken: 'lease',
  readOnly: false,
  messages: [message('user', 'start the background task')],
}
const stream = await runtime.stream(input)
let reply: UIMessage | undefined
for await (const update of readUIMessageStream({ stream })) reply = update
const first = reply?.parts
  .flatMap((part) => (part.type === 'text' ? [part.text] : []))
  .join('')
for (let attempt = 0; attempt < 100 && replies.length === 0; attempt++) {
  await Bun.sleep(20)
}
await runtime.closeAllForAgent(agent.id)
rmSync(dir, { recursive: true, force: true })
process.stdout.write(`${JSON.stringify({ first, replies })}\n`)
process.exit(0)

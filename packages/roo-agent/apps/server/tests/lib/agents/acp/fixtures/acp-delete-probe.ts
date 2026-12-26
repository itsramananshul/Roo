/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

/**
 * Has two chats with fake-acp-agent.ts through the real AcpAgentRuntime (and
 * the real acpx runtime), deletes one of them, and prints as one JSON line
 * which saved files hold the text of each before and after.
 *
 * It runs as its own process for the same reason as acp-runtime-probe.ts.
 *
 * Usage: bun acp-delete-probe.ts <plan>
 * Plans:
 * - `live`: the agent is still running when its chat is deleted.
 * - `restart`: Roo was restarted since the last message.
 * - `two-agents`: the chat was continued with a second agent.
 * - `starting`: Roo was restarted, and the chat is deleted while its agent
 *   starts again and hangs.
 */

import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createAcpxProvider } from '@roo/acpx-ai-provider'
import { AcpAgentRuntime } from '../../../../../src/lib/agents/acp/acp-agent-runtime'
import type { AcpAgentDefinition } from '../../../../../src/lib/agents/agent-types'

const [plan = 'live'] = process.argv.slice(2)
const dir = mkdtempSync(join(tmpdir(), 'roo-acp-delete-'))
const stateDir = join(dir, 'state')
const DELETED = '11111111-1111-4111-8111-111111111111'
const KEPT = '22222222-2222-4222-8222-222222222222'

const pids = new Set<number>()

function createRuntime(init = ''): AcpAgentRuntime {
  return new AcpAgentRuntime({
    serverPort: 1,
    rooDir: dir,
    stateDir,
    cancelGraceMs: 500,
    createProvider: (settings) =>
      createAcpxProvider({
        ...settings,
        processLifecycle: {
          onSpawned: (started) => {
            pids.add(started.pid)
            return settings.processLifecycle?.onSpawned?.(started)
          },
          onExit: (exited) => {
            pids.delete(exited.pid)
            return settings.processLifecycle?.onExit?.(exited)
          },
        },
        agentRegistryOverrides: {
          [settings.agent]: [
            'env',
            `FAKE_ACP_INIT=${init}`,
            `FAKE_ACP_CLOSE=${process.env.PROBE_CLOSE ?? ''}`,
            process.execPath,
            join(import.meta.dir, 'fake-acp-agent.ts'),
          ],
        },
      }),
  })
}

async function send(
  runtime: AcpAgentRuntime,
  conversationId: string,
  text: string,
  options: { agentId?: string; abortSignal?: AbortSignal } = {},
): Promise<void> {
  const stream = await runtime.stream({
    agent: {
      id: options.agentId ?? 'first-agent',
      name: 'Fake',
      type: 'custom',
      customConfig: { command: 'fake' },
      createdAt: 1,
      updatedAt: 1,
    } as AcpAgentDefinition,
    conversationId,
    browserToolLeaseToken: 'lease',
    readOnly: false,
    messages: [{ id: 'u1', role: 'user', parts: [{ type: 'text', text }] }],
    abortSignal: options.abortSignal,
  })
  for await (const _chunk of stream) {
    // Read to the end.
  }
}

function filesWith(text: string): number {
  return readdirSync(stateDir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .filter((entry) =>
      readFileSync(join(entry.parentPath, entry.name), 'utf8').includes(text),
    ).length
}

const count = () => ({
  deleted: filesWith('SECRETWORD'),
  kept: filesWith('KEEPWORD'),
})

let runtime = createRuntime()
await send(runtime, DELETED, 'my SECRETWORD')
await send(runtime, KEPT, 'my KEEPWORD')
if (plan === 'two-agents') {
  await send(runtime, DELETED, 'my SECRETWORD', { agentId: 'second-agent' })
}
const before = count()

if (plan === 'restart' || plan === 'starting') {
  await runtime.close('first-agent', DELETED)
  await runtime.close('first-agent', KEPT)
  runtime = createRuntime(plan === 'starting' ? 'hang' : '')
}
if (plan === 'starting') {
  const stop = new AbortController()
  const turn = send(runtime, DELETED, 'more SECRETWORD', {
    abortSignal: stop.signal,
  }).catch(() => undefined)
  await Bun.sleep(500)
  stop.abort()
  await turn
}
await runtime.deleteConversation(DELETED)
const after = count()
// A process that was still ending must not write the file again.
await Bun.sleep(1_500)
const later = count()
const alive = pids.size
for (const pid of pids) process.kill(pid, 'SIGKILL')
rmSync(dir, { recursive: true, force: true })
process.stdout.write(`${JSON.stringify({ before, after, later, alive })}\n`)
process.exit(0)

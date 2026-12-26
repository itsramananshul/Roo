/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

/**
 * Drives the real AcpAgentRuntime (and the real acpx runtime) against
 * fake-acp-agent.ts while the agent does not answer one method, then prints
 * what happened as one JSON line. It runs as its own process for the same
 * reason as acp-runtime-probe.ts.
 *
 * Usage: bun start-hang-probe.ts <chat> <held method[:ms]> <stopMs> <healMs>
 *        [scenario]
 * - `chat`: `new`; `saved` (a turn ran, then Roo was restarted); or `running`
 *   (a turn ran and its process is still there).
 * - `stopMs`: when to press Stop on message A, or `-` for never. `restarted`
 *   lets the agent start normally and stops once Roo has restarted it; only
 *   that second process hangs.
 * - `healMs`: when the agent answers everything again without a Stop, or `-`
 *   for never. After a Stop it does so at once, and message B is sent.
 */

import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createAcpxProvider } from '@roo/acpx-ai-provider'
import type { UIMessageChunk } from 'ai'
import { AcpAgentRuntime } from '../../../../../src/lib/agents/acp/acp-agent-runtime'
import type { AcpAgentDefinition } from '../../../../../src/lib/agents/agent-types'

const [
  chat = 'new',
  held = '',
  stopMs = '-',
  healMs = '-',
  scenario = 'reply',
] = process.argv.slice(2)
const dir = mkdtempSync(join(tmpdir(), 'roo-acp-hang-'))
const log = join(dir, 'agent.log')
const hangFile = join(dir, 'hang')
const newRuntime = () =>
  new AcpAgentRuntime({
    serverPort: 1,
    rooDir: dir,
    stateDir: join(dir, 'state'),
    stallTimeoutMs: Number(process.env.PROBE_STALL_MS ?? 60_000),
    cancelGraceMs: 1_000,
    setupStallMs: Number(process.env.PROBE_SETUP_MS ?? 60_000),
    createProvider: (settings) =>
      createAcpxProvider({
        ...settings,
        agentRegistryOverrides: {
          [settings.agent]: [
            'env',
            `FAKE_ACP_SCENARIO=${scenario}`,
            `FAKE_ACP_LOG=${log}`,
            `FAKE_ACP_HANG_FILE=${hangFile}`,
            process.execPath,
            join(import.meta.dir, 'fake-acp-agent.ts'),
          ],
        },
      }),
  })
const agent: AcpAgentDefinition = {
  id: 'fake',
  name: 'Fake',
  type: 'claude',
  createdAt: 1,
  updatedAt: 1,
}

function describe(chunk: UIMessageChunk): string {
  if (chunk.type === 'text-delta') return `text:${chunk.delta}`
  if (chunk.type === 'error') return `error:${chunk.errorText}`
  return chunk.type
}

/** Runs one message; `pending` when it has not ended within `limitMs`. */
async function send(
  runtime: AcpAgentRuntime,
  text: string,
  stopAt?: Promise<unknown>,
  limitMs = 12_000,
) {
  const stop = new AbortController()
  const started = Date.now()
  const chunks: string[] = []
  let reader: ReadableStreamDefaultReader<UIMessageChunk> | undefined
  stopAt?.then(() => {
    stop.abort(new DOMException('Conversation stopped', 'AbortError'))
    reader?.cancel('stop').catch(() => {})
  })
  const run = async () => {
    const stream = await runtime.stream({
      agent,
      conversationId: 'c1',
      browserToolLeaseToken: 'lease',
      readOnly: false,
      messages: [{ id: text, role: 'user', parts: [{ type: 'text', text }] }],
      abortSignal: stop.signal,
    })
    reader = stream.getReader()
    for (;;) {
      const next = await reader.read()
      if (next.done) return 'ended'
      chunks.push(describe(next.value))
    }
  }
  const outcome = await Promise.race([
    run().catch((error: Error) => `${error.name}: ${error.message}`),
    Bun.sleep(limitMs).then(() => 'pending'),
  ])
  return { outcome, ms: Date.now() - started, chunks }
}

const requests = () =>
  (existsSync(log) ? readFileSync(log, 'utf8') : '')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { method: string; pid: number })
const pids = () => [...new Set(requests().map((request) => request.pid))]
const isAlive = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

let runtime = newRuntime()
if (chat !== 'new') await send(runtime, 'before')
if (chat === 'saved') {
  await runtime.close('fake', 'c1')
  runtime = newRuntime()
}
const before = pids()
const heal = () => rmSync(hangFile, { force: true })
const until = async (reached: () => boolean) => {
  while (!reached()) await Bun.sleep(50)
}
let stopAt: Promise<unknown> | undefined
if (stopMs === 'restarted') {
  stopAt = until(() => requests().some((r) => r.method === 'session/prompt'))
    .then(() => writeFileSync(hangFile, held))
    .then(() => until(() => pids().length > 1))
    .then(() => Bun.sleep(500))
} else {
  writeFileSync(hangFile, held)
  if (stopMs !== '-') stopAt = Bun.sleep(Number(stopMs))
}
if (healMs !== '-') setTimeout(heal, Number(healMs))

const a = await send(runtime, 'A', stopAt)
const during = pids()
let b: Awaited<ReturnType<typeof send>> | undefined
if (stopAt) {
  heal()
  b = await send(runtime, 'B')
}
// Give killed processes a moment to be reaped before looking for survivors.
await Bun.sleep(300)
const result = {
  a,
  b,
  /** Processes there before message A, started for it, and left at the end. */
  launchesBefore: before.length,
  launches: pids().length,
  alive: pids().filter(isAlive).length,
  hungAlive: during.filter((pid) => isAlive(pid)).length,
  requests: requests().map((request) => request.method),
}
for (const pid of pids().filter(isAlive)) process.kill(pid, 'SIGKILL')
rmSync(dir, { recursive: true, force: true })
process.stdout.write(`${JSON.stringify({ probe: result })}\n`)
process.exit(0)

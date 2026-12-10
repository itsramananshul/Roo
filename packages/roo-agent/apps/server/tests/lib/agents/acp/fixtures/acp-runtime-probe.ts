/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

/**
 * Drives the real AcpAgentRuntime (and the real acpx runtime) against
 * fake-acp-agent.ts, then prints what happened as one JSON line.
 *
 * It runs as its own process because other test files replace `acpx/runtime`
 * with `mock.module`, which applies to every file in the same `bun test` run.
 *
 * Usage: bun acp-runtime-probe.ts <scenario> <plan>
 * Plans:
 * - `steer`: the first turn is cut short by its abort signal only ("steer
 *   now"), then a second turn runs.
 * - `stop`: the first turn is aborted and its stream cancelled (Stop), and a
 *   second turn starts right away.
 * - `one`: a single turn, read to its end.
 * - `watch`: a single turn, aborted after `PROBE_WATCH_MS`.
 */

import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createAcpxProvider } from '@roo/acpx-ai-provider'
import type { UIMessage, UIMessageChunk } from 'ai'
import { AcpAgentRuntime } from '../../../../../src/lib/agents/acp/acp-agent-runtime'
import type { AcpAgentDefinition } from '../../../../../src/lib/agents/agent-types'

const [scenario = 'reply', plan = 'one'] = process.argv.slice(2)
const env = (name: string, fallback: number) =>
  Number(process.env[name] ?? fallback)
const dir = mkdtempSync(join(tmpdir(), 'roo-acp-probe-'))
const log = join(dir, 'agent.log')
const runtime = new AcpAgentRuntime({
  serverPort: 1,
  rooDir: dir,
  stateDir: join(dir, 'state'),
  stallTimeoutMs: env('PROBE_STALL_MS', 60_000),
  cancelGraceMs: env('PROBE_GRACE_MS', 1_000),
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
const agent: AcpAgentDefinition = {
  id: 'fake',
  name: 'Fake',
  type: 'custom',
  customConfig: { command: 'fake' },
  createdAt: 1,
  updatedAt: 1,
} as AcpAgentDefinition

interface TurnReport {
  ended: boolean
  ms: number
  chunks: string[]
}

function describe(chunk: UIMessageChunk): string {
  if (chunk.type === 'text-delta') return `text:${chunk.delta}`
  if (chunk.type === 'error') return `error:${chunk.errorText}`
  return chunk.type
}

async function turn(
  text: string,
  options: { abortAfterMs?: number; stop?: boolean; limitMs?: number } = {},
): Promise<TurnReport> {
  const controller = new AbortController()
  const started = Date.now()
  const chunks: string[] = []
  const message: UIMessage = {
    id: crypto.randomUUID(),
    role: 'user',
    parts: [{ type: 'text', text }],
  }
  const stream = await runtime.stream({
    agent,
    conversationId: 'c1',
    browserToolLeaseToken: 'lease',
    readOnly: false,
    messages: [message],
    abortSignal: controller.signal,
  })
  const reader = stream.getReader()
  let stopped: Promise<unknown> | undefined
  if (options.abortAfterMs !== undefined) {
    setTimeout(() => {
      controller.abort()
      if (options.stop) stopped = reader.cancel('stop')
    }, options.abortAfterMs)
  }
  const ended = await Promise.race([
    (async () => {
      for (;;) {
        const next = await reader.read()
        if (next.done) return true
        chunks.push(describe(next.value))
      }
    })().catch(() => true),
    new Promise<boolean>((resolve) =>
      setTimeout(() => resolve(false), options.limitMs ?? 20_000),
    ),
  ])
  await stopped
  return { ended, ms: Date.now() - started, chunks }
}

const turns: TurnReport[] = []
let error: string | undefined
try {
  if (plan === 'steer') {
    turns.push(await turn('one', { abortAfterMs: 300 }))
    turns.push(await turn('two'))
  } else if (plan === 'stop') {
    turns.push(await turn('one', { abortAfterMs: 300, stop: true }))
    turns.push(await turn('two'))
  } else if (plan === 'watch') {
    const watchMs = env('PROBE_WATCH_MS', 2_000)
    turns.push(await turn('one', { abortAfterMs: watchMs }))
  } else {
    turns.push(await turn('one'))
  }
} catch (cause) {
  error = cause instanceof Error ? cause.message : String(cause)
}
const requests = readFileSync(log, 'utf8')
  .trim()
  .split('\n')
  .filter(Boolean)
  .map((line) => JSON.parse(line) as { method: string; pid: number })
for (const pid of new Set(requests.map((request) => request.pid))) {
  try {
    process.kill(pid, 'SIGKILL')
  } catch {
    // Already gone.
  }
}
rmSync(dir, { recursive: true, force: true })
process.stdout.write(
  `${JSON.stringify({ turns, requests: requests.map((r) => r.method), error })}\n`,
)
process.exit(0)

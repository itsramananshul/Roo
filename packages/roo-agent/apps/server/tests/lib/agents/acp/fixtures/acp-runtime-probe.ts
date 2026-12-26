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
 * - `switch-mode`: two Full access turns, then a Manual turn. `systemPrompts`
 *   lists the instructions each session new/load gave the agent, and
 *   `promptTexts` what each prompt said.
 * - `modes:<step>,<step>…`: one turn per access mode named. A step `restart`
 *   closes the runtime and goes on with a new one, as a restarted Roo does;
 *   `forget-saved-mode` removes the CLI mode from the saved session, as
 *   versions up to 0.0.200 did. `promptModes` lists the CLI mode each prompt
 *   ran in. `PROBE_AGENT` is the agent's type, `PROBE_MODES` the agent's
 *   `FAKE_ACP_MODES`.
 * - `watch`: a single turn, aborted after `PROBE_WATCH_MS`.
 * - `stop-setup`: a single turn, stopped after 500 ms (while a hanging agent
 *   is still starting).
 * `PROBE_INIT` and `PROBE_CHILD` are passed to the agent as `FAKE_ACP_INIT`
 * and `FAKE_ACP_CHILD`; `orphans` counts the agents' child processes left. On exit the probe
 * reports which agent processes were still alive (before it kills them).
 * `PROBE_WINDOWS` makes the runtime believe it is on Windows from the moment a
 * turn is stopped, with a stand-in `taskkill` first on PATH: `taskkills` lists
 * what it was called with, and it ends only the pid it was given.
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
import type { ChatAccessMode } from '@roo/shared/schemas/agent'
import { createFileSessionStore } from 'acpx/runtime'
import type { UIMessage, UIMessageChunk } from 'ai'
import {
  AcpAgentRuntime,
  type AcpAgentRuntimeOptions,
} from '../../../../../src/lib/agents/acp/acp-agent-runtime'
import type { AcpAgentDefinition } from '../../../../../src/lib/agents/agent-types'
import { deriveAcpSessionKey } from '../../../../../src/lib/agents/storage/acp-agent-store'

const [scenario = 'reply', plan = 'one'] = process.argv.slice(2)
const env = (name: string, fallback: number) =>
  Number(process.env[name] ?? fallback)
const dir = mkdtempSync(join(tmpdir(), 'roo-acp-probe-'))
const log = join(dir, 'agent.log')
const taskkillLog = join(dir, 'taskkill.log')
if (process.env.PROBE_WINDOWS) {
  writeFileSync(
    join(dir, 'taskkill'),
    `#!/bin/sh\necho "$@" >> '${taskkillLog}'\nkill -9 "$4"\n`,
    { mode: 0o755 },
  )
  process.env.PATH = `${dir}:${process.env.PATH}`
}
const stateDir = join(dir, 'state')
const options: AcpAgentRuntimeOptions = {
  serverPort: 1,
  rooDir: dir,
  stateDir,
  stallTimeoutMs: env('PROBE_STALL_MS', 60_000),
  cancelGraceMs: env('PROBE_GRACE_MS', 1_000),
  setupStallMs: env('PROBE_SETUP_MS', 60_000),
  createProvider: (settings) =>
    createAcpxProvider({
      ...settings,
      agentRegistryOverrides: {
        [settings.agent]: [
          'env',
          `FAKE_ACP_SCENARIO=${scenario}`,
          `FAKE_ACP_LOG=${log}`,
          `FAKE_ACP_INIT=${process.env.PROBE_INIT ?? ''}`,
          `FAKE_ACP_CHILD=${process.env.PROBE_CHILD ?? ''}`,
          `FAKE_ACP_MODES=${process.env.PROBE_MODES ?? ''}`,
          process.execPath,
          join(import.meta.dir, 'fake-acp-agent.ts'),
        ],
      },
    }),
}
let runtime = new AcpAgentRuntime(options)
const agent: AcpAgentDefinition = {
  id: 'fake',
  name: 'Fake',
  type: process.env.PROBE_AGENT ?? 'custom',
  customConfig: {
    command: 'fake',
    ...(process.env.PROBE_MODES ? { fullAccessModes: ['unattended'] } : {}),
  },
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

function userMessage(text: string): UIMessage {
  return {
    id: crypto.randomUUID(),
    role: 'user',
    parts: [{ type: 'text', text }],
  }
}

async function turn(
  text: string,
  options: {
    abortAfterMs?: number
    stop?: boolean
    limitMs?: number
    accessMode?: ChatAccessMode
    earlier?: UIMessage[]
  } = {},
): Promise<TurnReport> {
  const controller = new AbortController()
  const started = Date.now()
  const chunks: string[] = []
  let reader: ReadableStreamDefaultReader<UIMessageChunk> | undefined
  let stopped: Promise<unknown> | undefined
  if (options.abortAfterMs !== undefined) {
    setTimeout(() => {
      if (process.env.PROBE_WINDOWS) {
        Object.defineProperty(process, 'platform', { value: 'win32' })
      }
      controller.abort()
      if (options.stop) stopped = reader?.cancel('stop')
    }, options.abortAfterMs)
  }
  // Stop can land while the agent is still starting: stream() then rejects.
  const stream = await runtime
    .stream({
      agent,
      conversationId: 'c1',
      browserToolLeaseToken: 'lease',
      readOnly: false,
      accessMode: options.accessMode,
      messages: [...(options.earlier ?? []), userMessage(text)],
      abortSignal: controller.signal,
    })
    .catch((cause: unknown) => {
      chunks.push(
        `setup-error:${cause instanceof Error ? cause.message : String(cause)}`,
      )
      return undefined
    })
  if (!stream) return { ended: true, ms: Date.now() - started, chunks }
  reader = stream.getReader()
  const read = reader
  const ended = await Promise.race([
    (async () => {
      for (;;) {
        const next = await read.read()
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

/** One turn per step, each with everything said so far, as the chat sends it. */
async function runModes(steps: string[]): Promise<void> {
  const said: UIMessage[] = []
  for (const step of steps) {
    if (step === 'restart') {
      await runtime.closeAllForAgent(agent.id)
      runtime = new AcpAgentRuntime(options)
    } else if (step === 'forget-saved-mode') {
      await runtime.closeAllForAgent(agent.id)
      const store = createFileSessionStore({ stateDir })
      const record = await store.load(deriveAcpSessionKey(agent.id, 'c1'))
      if (!record) throw new Error('No saved session')
      await store.save({
        ...record,
        acpx: { ...record.acpx, desired_mode_id: undefined },
      })
    } else {
      const report = await turn(`message ${turns.length + 1}`, {
        accessMode: step as ChatAccessMode,
        earlier: said,
      })
      turns.push(report)
      said.push(userMessage(`message ${turns.length}`), {
        id: crypto.randomUUID(),
        role: 'assistant',
        parts: [{ type: 'text', text: `answer ${turns.length}` }],
      })
    }
  }
}

const turns: TurnReport[] = []
let error: string | undefined
try {
  if (plan.startsWith('modes:')) {
    await runModes(plan.slice('modes:'.length).split(','))
  } else if (plan === 'steer') {
    turns.push(await turn('one', { abortAfterMs: 300 }))
    turns.push(await turn('two'))
  } else if (plan === 'stop') {
    turns.push(await turn('one', { abortAfterMs: 300, stop: true }))
    turns.push(await turn('two'))
  } else if (plan === 'switch-mode') {
    turns.push(await turn('one', { accessMode: 'full' }))
    turns.push(await turn('two', { accessMode: 'full' }))
    turns.push(await turn('three', { accessMode: 'manual' }))
  } else if (plan === 'stop-setup') {
    turns.push(await turn('one', { abortAfterMs: 500, stop: true }))
  } else if (plan === 'watch') {
    const watchMs = env('PROBE_WATCH_MS', 2_000)
    turns.push(await turn('one', { abortAfterMs: watchMs }))
  } else {
    turns.push(await turn('one'))
  }
} catch (cause) {
  error = cause instanceof Error ? cause.message : String(cause)
}
// Give killed processes a moment to be reaped before checking for survivors.
await Bun.sleep(env('PROBE_SETTLE_MS', 300))
const requests = (existsSync(log) ? readFileSync(log, 'utf8') : '')
  .trim()
  .split('\n')
  .filter(Boolean)
  .map(
    (line) =>
      JSON.parse(line) as {
        method: string
        pid: number
        systemPrompt?: string
        promptText?: string
        mode?: string
      },
  )
const pids = [...new Set(requests.map((request) => request.pid))]
const alive = pids.filter((pid) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
})
const childTag = process.env.PROBE_CHILD
const childLog = `${log}.children`
// Only the children the fake agents reported, and only while that pid still is
// such a child: never by name, which would reach other processes.
const orphanPids = (existsSync(childLog) ? readFileSync(childLog, 'utf8') : '')
  .trim()
  .split('\n')
  .filter(Boolean)
  .map(Number)
  .filter(
    (pid) =>
      Bun.spawnSync(['ps', '-o', 'command=', '-p', String(pid)])
        .stdout.toString()
        .trim() === `sleep ${childTag}`,
  )
const orphans = orphanPids.length
for (const pid of [...pids, ...orphanPids]) {
  try {
    process.kill(pid, 'SIGKILL')
  } catch {
    // Already gone.
  }
}
const taskkills = (
  existsSync(taskkillLog) ? readFileSync(taskkillLog, 'utf8') : ''
)
  .split('\n')
  .filter(Boolean)
  .map((call) => {
    const pid = Number(call.split(' ').at(-1))
    return call.replace(String(pid), pids.includes(pid) ? '<agent>' : '<other>')
  })
rmSync(dir, { recursive: true, force: true })
process.stdout.write(
  `${JSON.stringify({ turns, requests: requests.map((r) => r.method), systemPrompts: requests.filter((r) => /^session\/(new|load|resume)$/.test(r.method)).map((r) => r.systemPrompt ?? ''), promptTexts: requests.filter((r) => r.method === 'session/prompt').map((r) => r.promptText ?? ''), promptModes: requests.filter((r) => r.method === 'session/prompt').map((r) => r.mode), launches: pids.length, alive: alive.length, orphans, taskkills, error })}\n`,
)
process.exit(0)

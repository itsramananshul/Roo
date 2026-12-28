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
 * - `stop`: the first turn is stopped the way ChatService does it (aborted, its
 *   stream cancelled, then `endAfterStop`), and a second turn starts right away.
 * - `stop-only`: the first turn of `stop`, and nothing after it.
 *   All three cut the first turn at the agent's first text. After a fixed time
 *   the agent might not have the message yet, and would then give the second
 *   turn the answer meant for the first.
 * - `one`: a single turn, read to its end.
 * - `switch-mode`: two Full access turns, then a Manual turn. `systemPrompts`
 *   lists the instructions each session new/load gave the agent, and
 *   `promptTexts` what each prompt said.
 * - `switch-account`: one turn per listed scenario on account "A", a warm-up,
 *   then two turns after the user signed in to account "B". Each turn gets
 *   the whole chat.
 * - `image`: a new session gets a chat with a picture in an earlier message
 *   and in the new one. `promptImages` counts the pictures in each prompt.
 * - `drop-model`: a turn on the agent's default model, one on `big-model`, then
 *   two on the default again.
 * - `drop-effort`: a turn with a high effort, then one without after the agent
 *   process went away. `drop-effort-live` keeps the agent running between the
 *   two turns. For both, `ranOn` lists the model and effort of each prompt.
 * - `resume`: a Full access turn with a model and an effort, then the same again
 *   after the agent process went away. `resume-changed` picks all three only
 *   for the second turn; `resume-stop` stops the second turn after 300 ms.
 * - `modes:<step>,<step>…`: one turn per access mode named. A step `restart`
 *   closes the runtime and goes on with a new one, as a restarted Roo does;
 *   `forget-saved-mode` removes the CLI mode from the saved session, as
 *   versions up to 0.0.200 did. `promptModes` lists the CLI mode each prompt
 *   ran in. `PROBE_AGENT` is the agent's type, `PROBE_MODES` the agent's
 *   `FAKE_ACP_MODES`.
 * - `incognito`: a warm-up and two turns that must not be saved. The agent's
 *   process is closed after each turn, so the second one resumes the session.
 *   `incognito-killed` ends the process from outside instead. `transcripts`
 *   says for each session new/load whether the agent may keep a transcript.
 * - `custom-apps`: two turns with an SSE-only app and one that is not running,
 *   for an agent that refuses SSE. The second app is started between the turns.
 * - `watch`: a single turn, aborted after `PROBE_WATCH_MS`.
 * - `stop-setup`: a single turn, stopped after 500 ms (while a hanging agent
 *   is still starting).
 * - `discard`, `discard-stop`, `discard-setup`: a scheduled run's turn, as
 *   `one`, `stop` or `stop-setup`, whose session is then discarded.
 * - `discard-start`: the same, stopped at the turn's first chunk, which is
 *   when the prompt is being sent.
 * `PROBE_IMAGES=1` makes the agent accept pictures; `PROBE_INCOGNITO=1` makes
 * the chat of `image` one that must not be saved.
 * `savedFiles` counts the session files left on disk.
 * - `delete`: the agent is deleted at the first text of its turn, or after
 *   `PROBE_DELETE_MS`, and a second turn is tried afterwards, by a client that
 *   has not heard of it yet.
 * - `delete-warm`: the agent is deleted while it warms up for a chat.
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
  readdirSync,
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
const accountFile = join(dir, 'account')
writeFileSync(accountFile, 'A')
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
  idleTimeoutMs: env('PROBE_IDLE_MS', 60_000),
  maxIdleSessions: plan === 'incognito' ? 0 : undefined,
  createProvider: (settings) =>
    createAcpxProvider({
      ...settings,
      agentRegistryOverrides: {
        [settings.agent]: [
          'env',
          `FAKE_ACP_SCENARIO=${scenario}`,
          `FAKE_ACP_LOG=${log}`,
          `FAKE_ACP_ACCOUNT=${accountFile}`,
          `FAKE_ACP_INIT=${process.env.PROBE_INIT ?? ''}`,
          `FAKE_ACP_CHILD=${process.env.PROBE_CHILD ?? ''}`,
          `FAKE_ACP_IMAGES=${process.env.PROBE_IMAGES ?? ''}`,
          `FAKE_ACP_NO_SSE=${plan === 'custom-apps' ? '1' : ''}`,
          `FAKE_ACP_OPTIONS=${/^(drop-|resume)/.test(plan) ? '1' : ''}`,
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
    ...(process.env.PROBE_MODES || plan.startsWith('resume')
      ? { fullAccessModes: ['unattended'] }
      : {}),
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

function userMessage(text: string, image?: string): UIMessage {
  return {
    id: crypto.randomUUID(),
    role: 'user',
    parts: [
      { type: 'text', text },
      ...(image
        ? [{ type: 'file' as const, mediaType: 'image/png', url: image }]
        : []),
    ],
  }
}

async function turn(
  text: string,
  options: {
    abortAfterMs?: number
    abortAtText?: boolean
    abortAtStart?: boolean
    onText?: () => void
    stop?: boolean
    limitMs?: number
    accessMode?: ChatAccessMode
    modelId?: string
    reasoningEffort?: string
    earlier?: UIMessage[]
    image?: string
    persist?: boolean
    apps?: { name: string; url: string }[]
  } = {},
): Promise<TurnReport> {
  const controller = new AbortController()
  const started = Date.now()
  const chunks: string[] = []
  let reader: ReadableStreamDefaultReader<UIMessageChunk> | undefined
  let stopped: Promise<unknown> | undefined
  const cut = () => {
    if (process.env.PROBE_WINDOWS) {
      Object.defineProperty(process, 'platform', { value: 'win32' })
    }
    controller.abort()
    if (!options.stop) return
    const ended = () => runtime.endAfterStop(agent.id, 'c1')
    if (reader) stopped = reader.cancel('stop').then(ended, ended)
    else ended()
  }
  if (options.abortAfterMs !== undefined) setTimeout(cut, options.abortAfterMs)
  // Stop can land while the agent is still starting: stream() then rejects.
  const stream = await runtime
    .stream({
      agent: {
        ...agent,
        modelId: options.modelId,
        reasoningEffort: options.reasoningEffort,
      },
      conversationId: 'c1',
      browserToolLeaseToken: 'lease',
      readOnly: false,
      accessMode: options.accessMode,
      messages: [...(options.earlier ?? []), userMessage(text, options.image)],
      persist: options.persist,
      browserContext: options.apps && { customMcpServers: options.apps },
      scheduled: plan.startsWith('discard'),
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
        if (next.value.type === 'text-delta') {
          options.onText?.()
          if (options.abortAtText) cut()
        }
        if (options.abortAtStart && chunks.length === 1) cut()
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
    turns.push(await turn('one', { abortAtText: true }))
    turns.push(await turn('two'))
  } else if (plan === 'stop') {
    turns.push(await turn('one', { abortAtText: true, stop: true }))
    turns.push(await turn('two'))
  } else if (plan === 'stop-only') {
    turns.push(await turn('one', { abortAtText: true, stop: true }))
  } else if (plan === 'switch-mode') {
    turns.push(await turn('one', { accessMode: 'full' }))
    turns.push(await turn('two', { accessMode: 'full' }))
    turns.push(await turn('three', { accessMode: 'manual' }))
  } else if (plan === 'switch-account') {
    const onAccountA = scenario.split(',').length
    const said = ['one', 'two', 'three', 'four'].slice(0, onAccountA + 2)
    for (const [index, text] of said.entries()) {
      if (index === onAccountA) {
        await runtime.warm({
          agent,
          conversationId: 'c1',
          browserToolLeaseToken: 'lease',
          readOnly: false,
        })
        writeFileSync(accountFile, 'B')
      }
      turns.push(
        await turn(text, {
          earlier: said.slice(0, index).map((said) => userMessage(said)),
        }),
      )
    }
  } else if (plan === 'image') {
    const image =
      'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='
    turns.push(
      await turn('what is this', {
        earlier: [userMessage('look', image)],
        image,
        persist: process.env.PROBE_INCOGNITO !== '1',
      }),
    )
  } else if (plan === 'drop-model') {
    turns.push(await turn('one'))
    turns.push(
      await turn('two', {
        modelId: 'big-model',
        earlier: ['one'].map((said) => userMessage(said)),
      }),
    )
    turns.push(
      await turn('three', {
        earlier: ['one', 'two'].map((said) => userMessage(said)),
      }),
    )
    turns.push(
      await turn('four', {
        earlier: ['one', 'two', 'three'].map((said) => userMessage(said)),
      }),
    )
  } else if (plan === 'drop-effort' || plan === 'drop-effort-live') {
    turns.push(await turn('one', { reasoningEffort: 'high' }))
    if (plan === 'drop-effort') await runtime.closeAllForAgent(agent.id)
    turns.push(
      await turn('two', { earlier: ['one'].map((said) => userMessage(said)) }),
    )
  } else if (plan.startsWith('resume')) {
    const picked = { modelId: 'big-model', reasoningEffort: 'high' }
    turns.push(
      plan === 'resume-changed'
        ? await turn('one', { accessMode: 'manual' })
        : await turn('one', picked),
    )
    await runtime.closeAllForAgent(agent.id)
    turns.push(
      await turn('two', {
        ...picked,
        earlier: [userMessage('one')],
        abortAfterMs: plan === 'resume-stop' ? 300 : undefined,
      }),
    )
  } else if (plan.startsWith('incognito')) {
    await runtime.warm({
      agent,
      conversationId: 'c1',
      browserToolLeaseToken: 'lease',
      readOnly: false,
      persist: false,
    })
    turns.push(await turn('one', { persist: false }))
    if (plan === 'incognito-killed') {
      for (const pid of new Set(
        readFileSync(log, 'utf8')
          .trim()
          .split('\n')
          .map((line) => (JSON.parse(line) as { pid: number }).pid),
      )) {
        process.kill(pid, 'SIGKILL')
      }
      await Bun.sleep(300)
    }
    turns.push(
      await turn('two', { persist: false, earlier: [userMessage('one')] }),
    )
  } else if (plan === 'custom-apps') {
    const serve = (port: number, status: number) =>
      Bun.serve({
        port,
        hostname: '127.0.0.1',
        fetch: () => Response.json({}, { status }),
      })
    const sseOnly = serve(0, 405)
    const offline = serve(0, 200)
    const offlinePort = Number(offline.port)
    await offline.stop(true)
    const apps = [
      { name: 'Old', url: `http://127.0.0.1:${sseOnly.port}/sse` },
      { name: 'Offline', url: `http://127.0.0.1:${offlinePort}/mcp` },
    ]
    turns.push(await turn('one', { apps }))
    const online = serve(offlinePort, 200)
    turns.push(await turn('two', { apps, earlier: [userMessage('one')] }))
    await Promise.all([sseOnly.stop(true), online.stop(true)])
  } else if (plan === 'stop-setup') {
    turns.push(await turn('one', { abortAfterMs: 500, stop: true }))
  } else if (plan.startsWith('discard')) {
    const stopAfterMs =
      plan === 'discard-stop' ? 300 : plan === 'discard-setup' ? 500 : undefined
    turns.push(
      await turn('one', {
        abortAfterMs: stopAfterMs,
        abortAtStart: plan === 'discard-start',
        stop: true,
        persist: false,
      }),
    )
    await runtime.discard(agent.id, 'c1')
  } else if (plan === 'delete') {
    const { promise: spoke, resolve: onText } = Promise.withResolvers<void>()
    const running = turn('one', { onText })
    await Promise.race([spoke, Bun.sleep(env('PROBE_DELETE_MS', 500))])
    await runtime.deleteAgent(agent.id)
    turns.push(await running)
    turns.push(await turn('two'))
  } else if (plan === 'delete-warm') {
    const warming = runtime
      .warm({
        agent,
        conversationId: 'c1',
        browserToolLeaseToken: 'lease',
        readOnly: false,
      })
      .catch(() => {})
    await Bun.sleep(500)
    await runtime.deleteAgent(agent.id)
    await Promise.race([warming, Bun.sleep(5_000)])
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
        transcript?: boolean
        promptText?: string
        images?: number
        model?: string
        effort?: string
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
const sessionsDir = join(dir, 'state', 'sessions')
const savedFiles = existsSync(sessionsDir) ? readdirSync(sessionsDir).length : 0
rmSync(dir, { recursive: true, force: true })
process.stdout.write(
  `${JSON.stringify({ turns, requests: requests.map((r) => r.method), systemPrompts: requests.filter((r) => /^session\/(new|load|resume)$/.test(r.method)).map((r) => r.systemPrompt ?? ''), transcripts: requests.filter((r) => /^session\/(new|load|resume)$/.test(r.method)).map((r) => r.transcript), promptTexts: requests.filter((r) => r.method === 'session/prompt').map((r) => r.promptText ?? ''), promptImages: requests.filter((r) => r.method === 'session/prompt').map((r) => r.images ?? 0), promptModes: requests.filter((r) => r.method === 'session/prompt').map((r) => r.mode), ranOn: requests.filter((r) => r.method === 'session/prompt').map((r) => `${r.model}/${r.effort}`), launches: pids.length, alive: alive.length, orphans, savedFiles, taskkills, error })}\n`,
)
process.exit(0)

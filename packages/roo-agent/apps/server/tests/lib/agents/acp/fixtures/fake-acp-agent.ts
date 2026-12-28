/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

/**
 * A minimal ACP agent on stdio (newline-delimited JSON-RPC) for tests that run
 * the real acpx runtime against a real process.
 *
 * `FAKE_ACP_SCENARIO` picks what each `session/prompt` does, by prompt number
 * (comma-separated, the last entry repeats):
 * - `reply`: one text chunk, then `end_turn`.
 * - `silent`: nothing at all; a `session/cancel` ends it as `cancelled`.
 * - `stuck`: one text chunk, then nothing, and `session/cancel` is ignored.
 * - `exit`: one text chunk, then the process exits with code 3.
 * - `limit:N`: an error for a prompt longer than N characters, else `reply`.
 * - `tool`: opens a tool call and stays silent while it "runs"; a cancel
 *   ends it as `cancelled`.
 * - `fail-details`: a bare "Internal error" with the reason in its data, as
 *   agents built on the ACP SDK answer when something unexpected goes wrong.
 * - `late-update`: a finished tool call, then an update to it without a
 *   status, as Claude Code's PostToolUse hook sends; then silent.
 * - `background`: one text chunk, then silence; a cancel ends it as
 *   `cancelled`, but like a CLI whose background task finishes, the agent
 *   works on by itself 2.5 s later (logged as `works-by-itself`).
 * - `late-reply[:ms[:pieces[:first[:piece]]]]`: one text chunk and a finished
 *   turn, then more text after it, like a background task's answer, in pieces
 *   300 ms apart. `first` and `piece` make those texts that many characters
 *   longer.
 * - `usage-limit`, `signed-out`: the prompt fails that way while the process runs on
 *   account "A", else one text chunk naming the account.
 * - `overloaded`: the prompt fails for a reason that is not the account's.
 * `FAKE_ACP_ACCOUNT` is a file with the account's name. It is read once, at
 * launch: like Codex, the agent keeps its account until the process ends.
 * `FAKE_ACP_INIT=hang` never answers `initialize` (a CLI stuck at start-up,
 * for example on a login prompt); `hang:N` does so only in the first N
 * launches (counted from the log), so a restarted agent starts normally.
 * `slow:MS` takes MS milliseconds to start.
 * `FAKE_ACP_HANG_FILE` names a file that holds a method. While it exists, no
 * agent answers that method; `<method>:<ms>` answers it that much later.
 * `FAKE_ACP_CLOSE=yes` makes it support `session/close`, as some CLIs do.
 * `FAKE_ACP_CHILD=<tag>` starts a long-lived child process (`sleep <tag>`)
 * at launch, as CLIs that run a server beside themselves do. Its pid is
 * appended to `<FAKE_ACP_LOG>.children`.
 * `FAKE_ACP_IMAGES=1` accepts pictures in prompts; without it, it does not.
 * `FAKE_ACP_NO_SSE=1` refuses a session with an SSE app, as Codex's adapter does.
 * `FAKE_ACP_OPTIONS=1` offers a model and an effort to pick; the log says with
 * each message which ones it runs on. As the real CLIs do, a loaded session
 * goes on with the model it last used (kept in `<FAKE_ACP_LOG>.models`).
 * `FAKE_ACP_MODES` gives sessions a mode, `own` until `session/set_mode`
 * changes it. A loaded session is back in `own` with `forget`; with `restore`
 * it is in the mode of its last prompt and the agent reports its mode as a
 * config option, as Claude Code's adapter does.
 * A session opened with Claude Code's `persistSession: false` is not kept: once
 * its process is gone, loading it fails as an unknown session.
 * Prompts are counted across restarts of the process when `FAKE_ACP_LOG` is
 * set (from the prompts already logged), so a restarted agent goes on to the
 * next scenario. Every message it receives is appended to `FAKE_ACP_LOG` as
 * one JSON line. It supports `session/load`, as the real CLIs do.
 */

import { spawn } from 'node:child_process'
import {
  appendFileSync,
  existsSync,
  readFileSync,
  writeFileSync,
} from 'node:fs'

const scenarios = (process.env.FAKE_ACP_SCENARIO ?? 'reply').split(',')
const logPath = process.env.FAKE_ACP_LOG
let prompts =
  logPath && existsSync(logPath)
    ? readFileSync(logPath, 'utf8')
        .split('\n')
        .filter((line) => line.includes('"session/prompt"')).length
    : 0
const priorLaunches =
  logPath && existsSync(logPath)
    ? readFileSync(logPath, 'utf8')
        .split('\n')
        .filter((line) => line.includes('"initialize"')).length
    : 0
const [initMode, initCount] = (process.env.FAKE_ACP_INIT ?? '').split(':')
const hangsAtInit =
  initMode === 'hang' &&
  (initCount === undefined || priorLaunches < Number(initCount))
if (process.env.FAKE_ACP_CHILD) {
  const child = spawn('sleep', [process.env.FAKE_ACP_CHILD], {
    stdio: 'ignore',
  })
  if (logPath) appendFileSync(`${logPath}.children`, `${child.pid}\n`)
}
const account = process.env.FAKE_ACP_ACCOUNT
  ? readFileSync(process.env.FAKE_ACP_ACCOUNT, 'utf8')
  : ''
const failures: Record<string, { code: number; message: string }> = {
  'usage-limit': { code: -32003, message: "You've hit your usage limit." },
  'signed-out': { code: -32000, message: 'Authentication required' },
  overloaded: { code: -32603, message: 'Selected model is at capacity.' },
}
let sessions = 0
const running = { model: 'default-model', effort: 'medium' }
const modelsPath = `${logPath}.models`

function usedModels(): Record<string, string> {
  return existsSync(modelsPath)
    ? (JSON.parse(readFileSync(modelsPath, 'utf8')) as Record<string, string>)
    : {}
}

function rememberModel(sessionId: string): void {
  if (!process.env.FAKE_ACP_OPTIONS) return
  const used = { ...usedModels(), [sessionId]: running.model }
  writeFileSync(modelsPath, JSON.stringify(used))
}

/** What the agent offers to pick, in the answers that report it. */
function options(): Record<string, unknown> {
  if (!process.env.FAKE_ACP_OPTIONS) return {}
  const select = (id: keyof typeof running, values: string[]) => ({
    id,
    name: id,
    category: id === 'effort' ? 'thought_level' : id,
    type: 'select',
    currentValue: running[id],
    options: values.map((value) => ({ value, name: value })),
  })
  return {
    configOptions: [
      select('model', ['default-model', 'big-model']),
      select('effort', ['medium', 'high']),
    ],
  }
}

/** Sessions the agent was told not to keep. */
const unkeptPath = `${logPath}.unkept`

function keepsNoTranscript(params: Record<string, unknown>): boolean {
  const meta = params._meta as
    | { claudeCode?: { options?: { persistSession?: boolean } } }
    | undefined
  return meta?.claudeCode?.options?.persistSession === false
}

function isUnkept(sessionId: unknown): boolean {
  if (!existsSync(unkeptPath)) return false
  return readFileSync(unkeptPath, 'utf8')
    .split('\n')
    .includes(String(sessionId))
}

const modeStyle = process.env.FAKE_ACP_MODES
/** This process serves one session at a time. */
let currentMode = 'own'
const pending = new Map<string, number | string>()
/** Sessions whose agent works on by itself after a cancel. */
const background = new Set<string>()

/** The mode the last prompt of this session ran in, from the log. */
function lastPromptMode(sessionId: unknown): string {
  const last = (logPath ? readFileSync(logPath, 'utf8') : '')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, string>)
    .findLast(
      (entry) =>
        entry.method === 'session/prompt' && entry.sessionId === sessionId,
    )
  return last?.mode ?? 'own'
}

/** The mode as a config option, for an agent that reports it. */
function modeState(): Record<string, unknown> {
  if (modeStyle !== 'restore') return {}
  const ids = [...new Set(['own', 'default', 'unattended', currentMode])]
  return {
    configOptions: [
      {
        id: 'mode',
        name: 'Mode',
        category: 'mode',
        type: 'select',
        currentValue: currentMode,
        options: ids.map((id) => ({ value: id, name: id })),
      },
    ],
  }
}

/** What a new or loaded session answers. A probe turns on one of the two. */
function reported(): Record<string, unknown> {
  return { ...options(), ...modeState() }
}

function send(message: unknown): void {
  process.stdout.write(`${JSON.stringify(message)}\n`)
}

function update(sessionId: string, value: Record<string, unknown>): void {
  send({
    jsonrpc: '2.0',
    method: 'session/update',
    params: { sessionId, update: value },
  })
}

function say(sessionId: string, text: string): void {
  update(sessionId, {
    sessionUpdate: 'agent_message_chunk',
    content: { type: 'text', text },
  })
}

function cancel(sessionId: string): void {
  const id = pending.get(sessionId)
  if (id === undefined) return
  pending.delete(sessionId)
  send({ jsonrpc: '2.0', id, result: { stopReason: 'cancelled' } })
  if (background.delete(sessionId)) setTimeout(workByItself, 2_500)
}

function workByItself(): void {
  if (!logPath) return
  const line = { method: 'works-by-itself', pid: process.pid }
  appendFileSync(logPath, `${JSON.stringify(line)}\n`)
}

function prompt(id: number | string, params: Record<string, unknown>): void {
  const sessionId = String(params.sessionId)
  rememberModel(sessionId)
  // This prompt is already in the log, so it is number `prompts`.
  const scenario =
    scenarios[Math.min(prompts - 1, scenarios.length - 1)] ?? 'reply'
  const turn = `turn ${prompts}`
  const [name, limit, pieces, firstExtra, pieceExtra] = scenario.split(':')
  const blocks = params.prompt as { text?: string }[]
  const length = blocks.reduce((sum, { text = '' }) => sum + text.length, 0)
  if (name === 'limit' && length > Number(limit)) {
    const error = { code: -32603, message: 'Internal error' }
    send({ jsonrpc: '2.0', id, error })
    return
  }
  switch (name) {
    case 'limit':
    case 'reply':
      say(sessionId, `${turn}: done`)
      send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } })
      return
    case 'usage-limit':
    case 'signed-out':
    case 'overloaded':
      if (account === 'A' || name === 'overloaded') {
        send({ jsonrpc: '2.0', id, error: failures[name] })
        return
      }
      say(sessionId, `answered by ${account}`)
      send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } })
      return
    case 'silent':
      pending.set(sessionId, id)
      return
    case 'stuck':
      say(sessionId, `${turn}: working`)
      return
    case 'background':
      say(sessionId, `${turn}: started a background task`)
      background.add(sessionId)
      pending.set(sessionId, id)
      return
    case 'late-reply':
      say(sessionId, `${turn}: first${'.'.repeat(Number(firstExtra) || 0)}`)
      send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } })
      for (let piece = 1; piece <= (Number(pieces) || 1); piece++) {
        setTimeout(
          () =>
            say(
              sessionId,
              `${turn}: later ${piece}. ${'x'.repeat(Number(pieceExtra) || 0)}`,
            ),
          (Number(limit) || 250) + (piece - 1) * 300,
        )
      }
      return
    case 'exit':
      say(sessionId, `${turn}: about to exit`)
      setTimeout(() => process.exit(3), 50)
      return
    case 'tool':
      update(sessionId, {
        sessionUpdate: 'tool_call',
        toolCallId: `tool-${prompts}`,
        title: 'long build',
        kind: 'execute',
        status: 'in_progress',
      })
      pending.set(sessionId, id)
      return
    case 'fail-details':
      send({
        jsonrpc: '2.0',
        id,
        error: {
          code: -32603,
          message: 'Internal error',
          data: {
            details: 'Input exceeds the maximum length of 1048576 characters.',
          },
        },
      })
      return
    case 'late-update': {
      const toolCallId = `tool-${prompts}`
      update(sessionId, {
        sessionUpdate: 'tool_call',
        toolCallId,
        title: 'Terminal',
        kind: 'execute',
        status: 'pending',
        rawInput: { command: 'ls' },
      })
      update(sessionId, {
        sessionUpdate: 'tool_call_update',
        toolCallId,
        status: 'completed',
        rawOutput: 'a',
      })
      update(sessionId, {
        sessionUpdate: 'tool_call_update',
        toolCallId,
        _meta: { claudeCode: { toolName: 'Bash', toolResponse: {} } },
      })
      pending.set(sessionId, id)
      return
    }
  }
}

function handle(method: string, params: Record<string, unknown>): unknown {
  const apps = (params.mcpServers ?? []) as { type?: string }[]
  if (process.env.FAKE_ACP_NO_SSE && apps.some(({ type }) => type === 'sse')) {
    throw Object.assign(new Error('MCP SSE transport is not supported'), {
      code: -32602,
    })
  }
  switch (method) {
    case 'initialize':
      return {
        protocolVersion: 1,
        agentCapabilities: {
          loadSession: true,
          ...(process.env.FAKE_ACP_IMAGES === '1'
            ? { promptCapabilities: { image: true } }
            : {}),
          ...(process.env.FAKE_ACP_CLOSE === 'yes' && {
            sessionCapabilities: { close: {} },
          }),
        },
        authMethods: [],
      }
    case 'session/new':
      sessions += 1
      currentMode = 'own'
      if (keepsNoTranscript(params)) {
        appendFileSync(unkeptPath, `fake-session-${process.pid}-${sessions}\n`)
      }
      return {
        sessionId: `fake-session-${process.pid}-${sessions}`,
        ...reported(),
      }
    case 'session/load':
      if (isUnkept(params.sessionId)) {
        throw Object.assign(new Error('Resource not found'), { code: -32002 })
      }
      running.model = usedModels()[String(params.sessionId)] ?? running.model
      currentMode =
        modeStyle === 'restore' ? lastPromptMode(params.sessionId) : 'own'
      return reported()
    case 'session/set_mode':
      currentMode = String(params.modeId)
      if (modeStyle === 'restore') {
        update(String(params.sessionId), {
          sessionUpdate: 'config_option_update',
          ...modeState(),
        })
      }
      return {}
    case 'session/set_config_option':
      if (params.configId === 'model') running.model = String(params.value)
      if (params.configId === 'effort') running.effort = String(params.value)
      return options()
    case 'session/close':
      return {}
    default:
      throw Object.assign(new Error(`Method not found: ${method}`), {
        code: -32601,
      })
  }
}

/** Whether the agent hangs on this request, or answers it only later. */
function heldBack(
  id: number | string,
  method: string,
  params: Record<string, unknown>,
): boolean {
  if (method === 'initialize' && hangsAtInit) return true
  const path = process.env.FAKE_ACP_HANG_FILE
  if (!path || !existsSync(path)) return false
  const [held, ms] = readFileSync(path, 'utf8').split(':')
  if (held !== method) return false
  if (ms !== undefined) {
    setTimeout(
      () => send({ jsonrpc: '2.0', id, result: handle(method, params) }),
      Number(ms),
    )
  }
  return true
}

if (initMode === 'slow') await Bun.sleep(Number(initCount))
let buffer = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk: string) => {
  buffer += chunk
  let newline = buffer.indexOf('\n')
  while (newline !== -1) {
    const line = buffer.slice(0, newline).trim()
    buffer = buffer.slice(newline + 1)
    newline = buffer.indexOf('\n')
    if (!line) continue
    const message = JSON.parse(line) as {
      id?: number | string
      method?: string
      params?: Record<string, unknown>
    }
    if (!message.method) continue
    if (logPath) {
      appendFileSync(
        logPath,
        `${JSON.stringify({
          method: message.method,
          pid: process.pid,
          sessionId: message.params?.sessionId,
          mode: currentMode,
          transcript: !keepsNoTranscript(message.params ?? {}),
          systemPrompt: (
            message.params?._meta as
              | { systemPrompt?: { append?: string } }
              | undefined
          )?.systemPrompt?.append,
          promptText: (
            message.params?.prompt as { text?: string }[] | undefined
          )
            ?.map((block) => block.text ?? '')
            .join(''),
          images: (
            message.params?.prompt as { type?: string }[] | undefined
          )?.filter((block) => block.type === 'image').length,
          ...running,
        })}\n`,
      )
    }
    const params = message.params ?? {}
    if (message.method === 'session/prompt') prompts += 1
    if (message.method === 'session/prompt' && message.id !== undefined) {
      prompt(message.id, params)
      continue
    }
    if (message.method === 'session/cancel') {
      cancel(String(params.sessionId))
      continue
    }
    if (message.id === undefined) continue
    if (heldBack(message.id, message.method, params)) continue
    try {
      send({
        jsonrpc: '2.0',
        id: message.id,
        result: handle(message.method, params),
      })
    } catch (error) {
      send({
        jsonrpc: '2.0',
        id: message.id,
        error: {
          code: (error as { code?: number }).code ?? -32603,
          message: error instanceof Error ? error.message : String(error),
        },
      })
    }
  }
})

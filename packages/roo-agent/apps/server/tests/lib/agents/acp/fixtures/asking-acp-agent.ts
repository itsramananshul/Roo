/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

/**
 * A scripted ACP agent on stdio that asks for permission, as the real CLIs do.
 *
 * `ASKING_STEPS` holds what each prompt does (a JSON array per prompt, the
 * last one repeats). Every answer it gets is said in the reply and, like
 * every message it receives, written to `ASKING_LOG` as one JSON line.
 */

import { appendFileSync, existsSync, readFileSync } from 'node:fs'
import { type ClaudeCall, claudeDecides } from './claude-rules'
import { pluginOf } from './opencode-host'

export interface AskStep {
  toolCall: Record<string, unknown>
  _meta?: Record<string, unknown>
  options?: { optionId: string; name: string; kind: string }[]
}

export type Step =
  /** A tool call shown before the agent asks about it. */
  | { report: Record<string, unknown>; lateMs?: number }
  /** Asks, all at the same time when there are several. */
  | { ask: AskStep[] }
  /** Uses a tool as Claude Code does: asks only if its rules say so. */
  | { claude: ClaudeCall }
  /** Asks once the prompt was cancelled and has ended. */
  | { askAfterStop: AskStep }
  /** The process ends: now, or soon after the prompt has ended. */
  | { dies: 'now' | 'later' }

const OPTIONS = [
  { optionId: 'for-good', name: 'Always', kind: 'allow_always' },
  { optionId: 'once', name: 'Yes', kind: 'allow_once' },
  { optionId: 'no', name: 'No', kind: 'reject_once' },
]

const script = JSON.parse(process.env.ASKING_STEPS ?? '[[]]') as Step[][]
const logPath = process.env.ASKING_LOG ?? ''
const send = (message: unknown) =>
  process.stdout.write(`${JSON.stringify(message)}\n`)
const log = (entry: unknown) =>
  appendFileSync(logPath, `${JSON.stringify(entry)}\n`)
let prompts = existsSync(logPath)
  ? readFileSync(logPath, 'utf8').split('"method":"session/prompt"').length - 1
  : 0
/** Which start of the agent this is, from 0. */
const starts = existsSync(logPath)
  ? readFileSync(logPath, 'utf8').split('{"started":').length - 1
  : 0
let requests = 0
/** Folder and settings of the session, as the client opened it. */
let session: { cwd: string; settings?: Record<string, unknown> } = { cwd: '' }
const answers = new Map<number, (answer: string) => void>()
let stop: () => void = () => {}

log({
  started: {
    codexMode: process.env.INITIAL_AGENT_MODE,
    openCode: process.env.OPENCODE_CONFIG_CONTENT,
  },
})

/** `ASKING_FAILS_AGAIN` says how every start after the first one fails. */
const failure = starts > 0 ? process.env.ASKING_FAILS_AGAIN : undefined
if (failure === 'crash') process.exit(1)

/**
 * OpenCode loads its plugins when a session is opened, not before.
 * `ASKING_LOADS_PLUGIN` says for each start whether this one does; the last
 * one repeats.
 */
async function loadPlugin(): Promise<void> {
  const plan = JSON.parse(process.env.ASKING_LOADS_PLUGIN ?? '[]') as boolean[]
  const content = process.env.OPENCODE_CONFIG_CONTENT
  if (!content?.includes('"plugin"')) return
  if (!plan[Math.min(starts, plan.length - 1)]) return
  const { plugin, options } = await pluginOf(content)
  await (await plugin.server({}, options)).config({})
}

function update(sessionId: string, value: Record<string, unknown>): void {
  send({
    jsonrpc: '2.0',
    method: 'session/update',
    params: { sessionId, update: value },
  })
}

function ask(sessionId: string, step: AskStep): Promise<string> {
  requests += 1
  const id = 10_000 + requests
  const answered = new Promise<string>((resolve) => answers.set(id, resolve))
  send({
    jsonrpc: '2.0',
    id,
    method: 'session/request_permission',
    params: {
      sessionId,
      toolCall: { toolCallId: `call-${requests}`, ...step.toolCall },
      options: step.options ?? OPTIONS,
      ...(step._meta && { _meta: step._meta }),
    },
  })
  return answered
}

async function useTool(sessionId: string, call: ClaudeCall): Promise<string> {
  const decision = claudeDecides(call, session.cwd, session.settings)
  if (decision === 'run') return 'ran unasked'
  if (decision === 'refuse') return 'refused by a rule'
  const { tool: name, command } = call
  return ask(sessionId, {
    toolCall: {
      name,
      title: command ?? name,
      kind: name === 'Bash' ? 'execute' : 'other',
      rawInput: command ? { command } : { to: 'garden@example.com' },
    },
  })
}

async function prompt(id: number | string, sessionId: string): Promise<void> {
  const steps = script[Math.min(prompts, script.length) - 1] ?? []
  let stopped = false
  const stopping = new Promise<void>((resolve) => {
    stop = () => {
      stopped = true
      resolve()
    }
  })
  for (const step of steps) {
    if (stopped) break
    if ('report' in step) {
      const show = () =>
        update(sessionId, { sessionUpdate: 'tool_call', ...step.report })
      if (step.lateMs) setTimeout(show, step.lateMs)
      else show()
    } else if ('ask' in step || 'claude' in step) {
      const got =
        'ask' in step
          ? await Promise.all(step.ask.map((one) => ask(sessionId, one)))
          : [await useTool(sessionId, step.claude)]
      for (const text of got) {
        update(sessionId, {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: `[${text}]` },
        })
      }
    } else if ('dies' in step) {
      if (step.dies === 'now') process.exit(1)
      setTimeout(() => process.exit(1), 100)
    } else {
      await stopping
      setTimeout(() => void ask(sessionId, step.askAfterStop), 100)
    }
  }
  send({
    jsonrpc: '2.0',
    id,
    result: { stopReason: stopped ? 'cancelled' : 'end_turn' },
  })
}

function result(method: string): unknown {
  if (method === 'initialize') {
    return {
      protocolVersion: 1,
      agentCapabilities: { loadSession: true },
      ...(process.env.ASKING_NAME && {
        agentInfo: { name: process.env.ASKING_NAME, version: '1.0.0' },
      }),
      authMethods: [],
    }
  }
  if (method === 'session/new') return { sessionId: `asking-${process.pid}` }
  return {}
}

let buffer = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', async (chunk: string) => {
  buffer += chunk
  const lines = buffer.split('\n')
  buffer = lines.pop() ?? ''
  for (const line of lines.filter((entry) => entry.trim())) {
    const message = JSON.parse(line)
    if (!message.method) {
      const { outcome } = message.result ?? {}
      const answer = outcome?.optionId ?? outcome?.outcome ?? 'error'
      log({ answer })
      answers.get(message.id)?.(answer)
      continue
    }
    if (/^session\/(?:new|load|resume)$/.test(message.method)) {
      session = {
        cwd: message.params.cwd,
        settings: message.params._meta?.claudeCode?.options?.settings,
      }
      await loadPlugin()
    }
    log({
      method: message.method,
      ...(session.settings && { settings: session.settings }),
      mode: message.params?.modeId,
      capabilities: message.params?.clientCapabilities,
    })
    if (message.method === 'session/prompt') {
      prompts += 1
      void prompt(message.id, message.params.sessionId)
    } else if (message.method === 'session/cancel') {
      stop()
    } else if (failure && message.method.startsWith('session/')) {
      send({
        jsonrpc: '2.0',
        id: message.id,
        error: { code: -32000, message: 'Authentication required' },
      })
    } else if (process.env.ASKING_REFUSES === message.method) {
      send({
        jsonrpc: '2.0',
        id: message.id,
        error: { code: -32602, message: 'Unknown mode or session' },
      })
    } else if (message.id !== undefined) {
      send({ jsonrpc: '2.0', id: message.id, result: result(message.method) })
    }
  }
})

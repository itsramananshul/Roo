/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

/**
 * Runs the real AcpAgentRuntime and acpx against an agent whose adapter stays
 * up while the CLI under it is gone, then prints what happened as one JSON
 * line. It is its own process because other test files mock `acpx/runtime`.
 *
 * Usage: bun lost-session-probe.ts <answer> <accessMode> <when>
 * - `answer`: what the adapter says from then on: `unknown` or `ended`.
 * - `when`: `once` loses the session after the first reply, `warm` before the
 *   first message, and `always` in every process, before any message.
 */

import {
  appendFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createAcpxProvider } from '@roo/acpx-ai-provider'
import type { ChatAccessMode } from '@roo/shared/schemas/agent'
import type { UIMessage } from 'ai'
import { AcpAgentRuntime } from '../../../../../src/lib/agents/acp/acp-agent-runtime'
import type { AcpAgentDefinition } from '../../../../../src/lib/agents/agent-types'

interface Request {
  id?: number
  method: string
  params?: { sessionId?: string; prompt?: { text?: string }[] }
}

const [answer = 'unknown', accessMode = 'full', when = 'once', agentLog] =
  process.argv.slice(2)

function readLines(path: string): string[] {
  return existsSync(path)
    ? readFileSync(path, 'utf8').split('\n').filter(Boolean)
    : []
}

function runAgent(log: string): void {
  const firstLaunch = readLines(log).length === 0
  appendFileSync(log, `${JSON.stringify({ launch: process.pid })}\n`)
  let lost = false

  const send = (message: object) =>
    process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`)
  const refuse = (id: number | undefined, code: number, message: string) =>
    send({ id, error: { code, message } })

  const handle = ({ id, method, params }: Request) => {
    if (method === 'initialize') {
      const agentCapabilities = { loadSession: true }
      send({
        id,
        result: { protocolVersion: 1, agentCapabilities, authMethods: [] },
      })
    } else if (method === 'session/new') {
      send({ id, result: { sessionId: `session-${process.pid}` } })
      lost = when === 'always' || (when === 'warm' && firstLaunch)
    } else if (lost && answer === 'ended') {
      refuse(id, -32603, 'Internal error: The session has ended.')
    } else if (lost) {
      refuse(id, -32002, `Resource not found: ${params?.sessionId}`)
    } else if (method === 'session/load' && when === 'warm') {
      // Nothing was said in it yet, so the CLI never saved it.
      refuse(id, -32002, `Resource not found: ${params?.sessionId}`)
    } else if (method === 'session/prompt') {
      const text = params?.prompt?.map((block) => block.text).join('')
      const prompt = { sessionId: params?.sessionId, text }
      appendFileSync(log, `${JSON.stringify({ prompt })}\n`)
      send({
        method: 'session/update',
        params: {
          sessionId: params?.sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'done' },
          },
        },
      })
      send({ id, result: { stopReason: 'end_turn' } })
      lost = when === 'once' && firstLaunch
    } else if (id !== undefined) {
      send({ id, result: {} })
      lost = when === 'always'
    }
  }

  let buffer = ''
  process.stdin.setEncoding('utf8')
  process.stdin.on('data', (chunk: string) => {
    const lines = (buffer + chunk).split('\n')
    buffer = lines.pop() ?? ''
    for (const line of lines) if (line.trim()) handle(JSON.parse(line))
  })
}

async function runChat(): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'roo-lost-session-'))
  const log = join(dir, 'agent.log')
  const runtime = new AcpAgentRuntime({
    serverPort: 1,
    rooDir: dir,
    stateDir: join(dir, 'state'),
    createProvider: (settings) =>
      createAcpxProvider({
        ...settings,
        agentRegistryOverrides: {
          [settings.agent]: [
            process.execPath,
            import.meta.path,
            answer,
            accessMode,
            when,
            log,
          ],
        },
      }),
  })
  const agent: AcpAgentDefinition = {
    id: 'fake',
    name: 'Fake',
    type: 'custom',
    customConfig: { command: 'fake', fullAccessModes: ['unattended'] },
    createdAt: 1,
    updatedAt: 1,
  }
  const turn = {
    agent,
    conversationId: 'c1',
    browserToolLeaseToken: 'lease',
    readOnly: false,
    accessMode: accessMode as ChatAccessMode,
  }
  const messages: UIMessage[] = []
  const say = (role: UIMessage['role'], text: string) =>
    messages.push({
      id: crypto.randomUUID(),
      role,
      parts: [{ type: 'text', text }],
    })

  const replies: string[] = []
  const send = async (text: string) => {
    say('user', text)
    let reply = ''
    try {
      const stream = await runtime.stream({ ...turn, messages: [...messages] })
      for await (const chunk of stream) {
        if (chunk.type === 'text-delta') reply += chunk.delta
        if (chunk.type === 'error') reply += `error: ${chunk.errorText}`
      }
    } catch (error) {
      reply = `error: ${error instanceof Error ? error.message : error}`
    }
    say('assistant', reply)
    replies.push(reply)
  }

  if (when === 'warm') {
    say('user', 'earlier question')
    say('assistant', 'earlier answer')
    // The first setting fails, as it does on a session that is lost.
    await runtime.warm(turn).catch(() => {})
  }
  await send('first question')
  await send('second question')
  await send('third question')
  await runtime.closeAllForAgent(agent.id)

  const prompts = readLines(log).flatMap(
    (line) => (JSON.parse(line) as { prompt?: object }).prompt ?? [],
  )
  rmSync(dir, { recursive: true, force: true })
  process.stdout.write(`${JSON.stringify({ replies, prompts })}\n`)
  process.exit(0)
}

if (agentLog) runAgent(agentLog)
else await runChat()

/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { afterEach, describe, expect, it, spyOn } from 'bun:test'
import {
  chmodSync,
  mkdtempSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AcpAgentRuntime } from '../../../../src/lib/agents/acp/acp-agent-runtime'
import { anyErrorLog } from '../../../../src/lib/agents/acp/start-failure'
import type { AcpAgentDefinition } from '../../../../src/lib/agents/agent-types'
import { logger } from '../../../../src/lib/logger'

const FAKE_KEY = 'fake-key-0123456789'
const dirs: string[] = []

afterEach(() => {
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true })
})

/** Answers each prompt, then leaves; a later turn has to start it again. */
const ONE_TURN_AGENT = `
const say = (m) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\\n')
for await (const line of require('node:readline').createInterface({ input: process.stdin })) {
  const r = JSON.parse(line)
  if (r.method === 'initialize') say({ id: r.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } })
  else if (r.method === 'session/new') say({ id: r.id, result: { sessionId: 's1' } })
  else if (r.method === 'session/prompt') { say({ id: r.id, result: { stopReason: 'end_turn' } }); setTimeout(() => process.exit(0), 50) }
  else if (r.id !== undefined) say({ id: r.id, result: {} })
}
`

/** Refuses the session with an error code of its own. */
const REFUSING_AGENT = `
const say = (m) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\\n')
for await (const line of require('node:readline').createInterface({ input: process.stdin })) {
  const r = JSON.parse(line)
  if (r.method === 'initialize') say({ id: r.id, result: { protocolVersion: 1, agentCapabilities: {} } })
  else if (r.id !== undefined) say({ id: r.id, error: { code: 401, message: 'bad key ' + process.env.MY_KEY } })
}
`

/** Starts well, then answers the message with an error that quotes its key. */
const FAILING_AGENT = `
const say = (m) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\\n')
for await (const line of require('node:readline').createInterface({ input: process.stdin })) {
  const r = JSON.parse(line)
  const key = process.env.MY_KEY
  if (r.method === 'initialize') say({ id: r.id, result: { protocolVersion: 1, agentCapabilities: {} } })
  else if (r.method === 'session/new') say({ id: r.id, result: { sessionId: 's1' } })
  else if (r.method === 'session/prompt') {
    if (process.env.MODE === 'late') say({ method: 'session/update', params: { sessionId: 's1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'working' } } } })
    say({ id: r.id, error: { code: -32603, message: 'API error 401: bad key ' + key, data: { details: key } } })
  } else if (r.id !== undefined) say({ id: r.id, result: {} })
}
`

interface TestAgent {
  command: string
  env?: Record<string, string>
  workingDirectory?: string
}

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'roo-start-log-'))
  dirs.push(dir)
  return dir
}

/**
 * Sends a custom agent `turns` messages and returns everything logged and
 * everything the user was told about it.
 */
async function outputOf(
  agent: TestAgent,
  turns: ((turn: number) => void)[] = [() => {}],
): Promise<{ log: string; shown: string }> {
  const dir = tempDir()
  const lines: string[] = []
  const shown: string[] = []
  const spies = (['debug', 'info', 'warn', 'error'] as const).map((level) =>
    spyOn(logger, level).mockImplementation((...entry: unknown[]) => {
      lines.push(JSON.stringify(entry))
    }),
  )
  const runtime = new AcpAgentRuntime({
    serverPort: 1,
    rooDir: dir,
    stateDir: join(dir, 'state'),
  })
  try {
    for (const [turn, before] of turns.entries()) {
      before(turn)
      const stream = await runtime.stream({
        agent: {
          id: 'mine',
          name: 'My Agent',
          type: 'custom',
          customConfig: { command: agent.command, env: agent.env },
          workingDirectory: agent.workingDirectory ?? dir,
          createdAt: 1,
          updatedAt: 1,
        } as AcpAgentDefinition,
        conversationId: 'c1',
        browserToolLeaseToken: 'lease',
        readOnly: false,
        messages: [
          { id: 'u1', role: 'user', parts: [{ type: 'text', text: 'hi' }] },
        ],
      })
      for await (const chunk of stream) {
        if (chunk.type === 'error') shown.push(chunk.errorText)
      }
      await Bun.sleep(150)
    }
  } catch (error) {
    shown.push(error instanceof Error ? error.message : String(error))
  } finally {
    await runtime.close('mine', 'c1').catch(() => {})
    for (const spy of spies) spy.mockRestore()
  }
  return { log: lines.join('\n'), shown: shown.join('\n') }
}

/** What the log says of an error that only quotes what an agent said. */
function logOfQuote(text: string): string {
  const log = anyErrorLog(new Error(`The turn did not start: ${text}`))
  return JSON.stringify(log)
}

describe.skipIf(process.platform === 'win32')(
  'the log of a failed start',
  () => {
    it.each([
      [
        'its env, with a missing folder',
        {
          command: 'my-agent',
          env: { MY_KEY: FAKE_KEY },
          workingDirectory: '/no/such/folder',
        },
        'working folder no longer exists',
      ],
      [
        'its command, with a missing folder',
        {
          command: `my-agent --api-key ${FAKE_KEY}`,
          workingDirectory: '/no/such/folder',
        },
        'working folder no longer exists',
      ],
      [
        'its own error output',
        {
          command: '/bin/sh -c "echo bad key $MY_KEY >&2; exit 3"',
          env: { MY_KEY: FAKE_KEY },
        },
        'closed while it was starting',
      ],
    ])('never holds a key from %s', async (_, agent, reason) => {
      const { log, shown } = await outputOf(agent)
      expect(shown).toContain(reason)
      expect(log).toContain('ACP agent preparation failed')
      expect(log).toContain(reason)
      expect(log).not.toContain(FAKE_KEY)
    })

    it('names the system error when the folder may not be entered', async () => {
      const folder = tempDir()
      chmodSync(folder, 0o000)
      const { log, shown } = await outputOf({
        command: `my-agent --api-key ${FAKE_KEY}`,
        workingDirectory: folder,
      })
      chmodSync(folder, 0o700)
      expect(shown).toStartWith('My Agent could not start.')
      expect(log).toContain('"code":"EACCES"')
      expect(log).not.toContain(FAKE_KEY)
    })

    it('never holds a key from its reply, whatever the error code', async () => {
      const script = join(tempDir(), 'agent.js')
      writeFileSync(script, REFUSING_AGENT)
      const key = 'fake-refused-0123456789'
      expect(logOfQuote(key)).toContain(key)
      const { log } = await outputOf({
        command: `${process.execPath} ${script}`,
        env: { MY_KEY: key },
      })
      expect(log).toContain('"code":401')
      expect(log).not.toContain(key)
      expect(logOfQuote(key)).not.toContain(key)
    })

    it.each([
      ['at once', 'early'],
      ['after it began to answer', 'late'],
    ])(
      'never holds what an agent says when it fails mid-chat %s',
      async (_, mode) => {
        const script = join(tempDir(), 'agent.js')
        writeFileSync(script, FAILING_AGENT)
        const key = `fake-${mode}-0123456789`
        expect(logOfQuote(key)).toContain(key)
        const { log, shown } = await outputOf({
          command: `${process.execPath} ${script}`,
          env: { MY_KEY: key, MODE: mode },
        })
        expect(log).toContain('ACP agent stream failed')
        expect(log).toContain('My Agent failed')
        expect(log).toContain('"kind":"AcpxError"')
        expect(log).toContain('"code":"RUNTIME"')
        expect(log).not.toContain(key)
        expect(log).not.toContain('API error 401')
        expect(logOfQuote(key)).not.toContain(key)
        // The user still reads the agent's own words in the chat.
        expect(shown).toContain('API error 401')
      },
    )

    it('never holds a key, nor shows one, when the agent cannot restart mid-chat', async () => {
      const folder = tempDir()
      const script = join(tempDir(), 'agent.js')
      writeFileSync(script, ONE_TURN_AGENT)
      const { log, shown } = await outputOf(
        {
          command: `${process.execPath} ${script} --api-key ${FAKE_KEY}`,
          workingDirectory: folder,
        },
        [() => {}, () => renameSync(folder, `${folder}-gone`)],
      )
      dirs.push(`${folder}-gone`)
      expect(shown).toContain('working folder no longer exists')
      expect(shown).not.toContain(FAKE_KEY)
      expect(log).toContain('working folder no longer exists')
      expect(log).not.toContain(FAKE_KEY)
    })
  },
)

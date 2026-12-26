/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

/**
 * Runs a turn on an agent that ignores its input closing and has a child of
 * its own, then stops the server the way the browser does. The parent test
 * checks which of the processes named in `<dir>/pids` are left.
 *
 * Usage: ROO_DIR=<throwaway dir> bun quit-probe.ts <dir> [term]
 * `term`: the agent ignores SIGTERM too.
 */

import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { AcpAgentRuntime } from '../../../../../src/lib/agents/acp/acp-agent-runtime'
import { getDataDir } from '../../../../../src/lib/data-dir'
import { Application } from '../../../../../src/main'

const [dir = '', ignore = ''] = process.argv.slice(2)
// stop() removes the server's config file: never outside the test's folder.
if (!dir || getDataDir() !== dir)
  throw new Error('ROO_DIR must be the test dir')

const script = join(dir, 'agent.js')
writeFileSync(
  script,
  `
const { spawn } = require('node:child_process')
const child = spawn('/bin/sleep', ['300'], { stdio: 'ignore' })
require('node:fs').writeFileSync(${JSON.stringify(join(dir, 'pids'))}, process.pid + ' ' + child.pid)
if (${JSON.stringify(ignore)} === 'term') process.on('SIGTERM', () => {})
setInterval(() => {}, 1000)
const say = (m) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\\n')
let buffer = ''
process.stdin.on('data', (data) => {
  buffer += data
  for (let end; (end = buffer.indexOf('\\n')) >= 0; buffer = buffer.slice(end + 1)) {
    const r = JSON.parse(buffer.slice(0, end))
    if (r.method === 'initialize') say({ id: r.id, result: { protocolVersion: 1, agentCapabilities: {} } })
    else if (r.method === 'session/new') say({ id: r.id, result: { sessionId: 's' } })
    else if (r.method === 'session/prompt') say({ method: 'session/update', params: { sessionId: 's', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'working' } } } })
    else if (r.id !== undefined) say({ id: r.id, result: {} })
  }
})
`,
)

const runtime = new AcpAgentRuntime({
  serverPort: 1,
  rooDir: dir,
  stateDir: join(dir, 'state'),
})
const stream = await runtime.stream({
  agent: {
    id: 'stubborn',
    name: 'Stubborn',
    type: 'custom',
    customConfig: { command: `${process.execPath} ${script}` },
    createdAt: 1,
    updatedAt: 1,
  },
  conversationId: 'c1',
  browserToolLeaseToken: 'lease',
  readOnly: false,
  messages: [{ id: 'm', role: 'user', parts: [{ type: 'text', text: 'hi' }] }],
  abortSignal: new AbortController().signal,
})
for await (const chunk of stream) {
  if (chunk.type === 'text-delta') {
    new Application({} as never).stop('SIGTERM')
  }
}

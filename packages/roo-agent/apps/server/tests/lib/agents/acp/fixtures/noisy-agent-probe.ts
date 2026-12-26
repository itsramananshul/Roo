/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

/**
 * Talks to an agent that prints what the protocol libraries cannot use. The
 * parent test reads this process's output, which the launchers keep in a file.
 *
 * Usage: bun noisy-agent-probe.ts <dir> <chat|probe> <mode>
 */

import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { probeAcpAgent } from '../../../../../src/api/services/acpx-probe/probeAgent'
import { AcpAgentRuntime } from '../../../../../src/lib/agents/acp/acp-agent-runtime'

const [dir = '', what, mode = ''] = process.argv.slice(2)
const script = join(dir, 'agent.js')
writeFileSync(
  script,
  `
const key = process.env.MY_KEY, mode = process.env.MODE
const raw = (t) => process.stdout.write(t + '\\n')
const say = (m) => raw(JSON.stringify({ jsonrpc: '2.0', ...m }))
process.stderr.write('its own error output: ' + key + '\\n')
if (mode === 'text') raw('Error: 401 bad key ' + key)
if (mode === 'object') raw(JSON.stringify({ level: 'error', msg: key }))
for await (const line of require('node:readline').createInterface({ input: process.stdin })) {
  const r = JSON.parse(line)
  if (r.method === 'initialize') say({ id: r.id, result: { protocolVersion: 1, agentCapabilities: {} } })
  else if (r.method === 'session/new') {
    say({ id: r.id, result: { sessionId: 's1' } })
    if (mode === 'unknown id') say({ id: 'id-' + key, result: {} })
  } else if (r.method === 'session/prompt') {
    if (mode === 'bad update') say({ method: 'session/update', params: { sessionId: 's1', update: { sessionUpdate: key } } })
    if (mode === 'late text') raw('stack trace with ' + key)
    say({ id: r.id, result: { stopReason: 'end_turn' } })
  } else if (r.id !== undefined) say({ id: r.id, result: {} })
}
`,
)
const command = `${process.execPath} ${script}`
const env = { MY_KEY: process.env.FAKE_KEY ?? '', MODE: mode }

if (what === 'probe') {
  await probeAcpAgent({
    type: 'custom',
    command,
    env,
    cwd: dir,
    timeoutMs: 6_000,
  })
} else {
  const runtime = new AcpAgentRuntime({
    serverPort: 1,
    rooDir: dir,
    stateDir: join(dir, 'state'),
  })
  const stream = await runtime.stream({
    agent: {
      id: 'noisy',
      name: 'Noisy',
      type: 'custom',
      customConfig: { command, env },
      workingDirectory: dir,
      createdAt: 1,
      updatedAt: 1,
    },
    conversationId: 'c1',
    browserToolLeaseToken: 'lease',
    readOnly: false,
    messages: [
      { id: 'm', role: 'user', parts: [{ type: 'text', text: 'hi' }] },
    ],
  })
  for await (const _ of stream) {
    // Only what is printed on the way matters.
  }
  await runtime.close('noisy', 'c1')
}
await Bun.sleep(100)
process.exit(0)

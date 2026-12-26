/**
 * Runs one turn on the real acpx runtime with a fake ACP agent that sends the
 * given session updates, then prints the tool results as one JSON line.
 *
 * It runs as its own process because other test files replace `acpx/runtime`
 * with `mock.module`, which applies to every file in the same `bun test` run.
 *
 * Usage: bun tool-result-probe.ts <JSON list of session updates>
 */

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createAcpxProvider } from '../../src/provider.ts'
import { convertReadableStreamToArray } from './streams.ts'

const [updates = '[]'] = process.argv.slice(2)
const dir = mkdtempSync(join(tmpdir(), 'acpx-tool-result-'))
const provider = createAcpxProvider({
  agent: 'fake',
  cwd: dir,
  sessionKey: 'tool-result',
  sessionMode: 'persistent',
  stateDir: join(dir, 'state'),
  permissionMode: 'approve-all',
  agentRegistryOverrides: {
    fake: [
      'env',
      `FAKE_ACP_UPDATES=${updates}`,
      process.execPath,
      join(import.meta.dir, 'fake-acp-agent.ts'),
    ],
  },
})

let results: unknown[] = []
try {
  const { stream } = await provider.languageModel().doStream({
    prompt: [{ role: 'user', content: [{ type: 'text', text: 'go' }] }],
  })
  const parts = await convertReadableStreamToArray(stream)
  results = parts.filter((part) => part.type === 'tool-result')
} finally {
  await provider.close('probe-end').catch(() => {})
  rmSync(dir, { recursive: true, force: true })
}
process.stdout.write(`${JSON.stringify(results)}\n`)
process.exit(0)

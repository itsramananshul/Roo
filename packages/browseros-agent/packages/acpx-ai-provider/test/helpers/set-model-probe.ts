/**
 * Runs `AcpxProvider.setModel` against the real acpx runtime and a fake ACP
 * agent, then prints what reached the agent as one JSON line.
 *
 * It runs as its own process because other test files replace `acpx/runtime`
 * with `mock.module`, which applies to every file in the same `bun test` run.
 *
 * Usage: bun set-model-probe.ts <legacy|config> <model>
 */

import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createAcpxProvider } from '../../src/provider.ts'

const [control = 'legacy', model = ''] = process.argv.slice(2)
const dir = mkdtempSync(join(tmpdir(), 'acpx-set-model-'))
const logPath = join(dir, 'agent.log')
const provider = createAcpxProvider({
  agent: 'fake',
  cwd: dir,
  sessionKey: `set-model-${control}`,
  sessionMode: 'persistent',
  stateDir: join(dir, 'state'),
  permissionMode: 'approve-all',
  agentRegistryOverrides: {
    fake: [
      'env',
      `FAKE_ACP_MODEL_CONTROL=${control}`,
      `FAKE_ACP_LOG=${logPath}`,
      process.execPath,
      join(import.meta.dir, 'fake-acp-agent.ts'),
    ],
  },
})

let error: string | undefined
let currentModelId: string | undefined
try {
  await provider.prepare()
  try {
    await provider.setModel(model)
  } catch (cause) {
    error = cause instanceof Error ? cause.message : String(cause)
  }
  currentModelId = (await provider.getModels())?.currentModelId
} finally {
  await provider.close('probe-end').catch(() => {})
}
const requests = readFileSync(logPath, 'utf8')
  .trim()
  .split('\n')
  .filter(Boolean)
  .map((line) => JSON.parse(line))
rmSync(dir, { recursive: true, force: true })
process.stdout.write(`${JSON.stringify({ requests, currentModelId, error })}\n`)
process.exit(0)

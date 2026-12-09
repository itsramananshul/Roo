/**
 * Model switching through the real acpx runtime.
 *
 * Earlier versions of `setModel` called `setConfigOption('model', …)`. acpx
 * rejects that with ACP_BACKEND_UNSUPPORTED_CONTROL for any agent whose model
 * option is not literally named `model`, and for agents that only support the
 * legacy `session/set_model` call, so the switch never happened and the turn
 * ran on the CLI's default model. These tests run the real acpx runtime
 * against a fake ACP agent process (in a child process, see
 * `set-model-probe.ts`) and check which protocol call reaches the agent.
 */

import { describe, expect, test } from 'bun:test'
import { join } from 'node:path'

interface ProbeResult {
  requests: Array<{ method: string; params: Record<string, unknown> }>
  currentModelId?: string
  error?: string
}

const probeScript = join(import.meta.dir, '..', 'helpers', 'set-model-probe.ts')

async function probe(
  control: 'legacy' | 'config',
  model: string,
): Promise<ProbeResult> {
  const child = Bun.spawn([process.execPath, probeScript, control, model], {
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [stdout, stderr] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ])
  await child.exited
  const line = stdout.trim().split('\n').at(-1)
  if (!line) throw new Error(`probe printed nothing: ${stderr}`)
  return JSON.parse(line) as ProbeResult
}

describe('AcpxProvider.setModel against the real acpx runtime', () => {
  test('uses the legacy session/set_model call for an agent without a model config option', async () => {
    const result = await probe('legacy', 'model-b')

    expect(result.error).toBeUndefined()
    const setModel = result.requests.find(
      (r) => r.method === 'session/set_model',
    )
    expect(setModel?.params).toMatchObject({ modelId: 'model-b' })
    expect(
      result.requests.some((r) => r.method === 'session/set_config_option'),
    ).toBe(false)
    expect(result.currentModelId).toBe('model-b')
  }, 30_000)

  test('uses the advertised model config id when it is not named "model"', async () => {
    const result = await probe('config', 'model-b')

    expect(result.error).toBeUndefined()
    const setOption = result.requests.find(
      (r) => r.method === 'session/set_config_option',
    )
    expect(setOption?.params).toMatchObject({
      configId: 'model_select',
      value: 'model-b',
    })
    expect(result.currentModelId).toBe('model-b')
  }, 30_000)

  test('reports a model the agent does not offer instead of keeping the default silently', async () => {
    const result = await probe('config', 'model-z')

    expect(result.error).toBeString()
    expect(result.currentModelId).toBe('model-a')
  }, 30_000)

  test('does nothing for an empty model id', async () => {
    const result = await probe('legacy', '   ')

    expect(result.error).toBeUndefined()
    expect(result.requests.some((r) => r.method === 'session/set_model')).toBe(
      false,
    )
  }, 30_000)
})

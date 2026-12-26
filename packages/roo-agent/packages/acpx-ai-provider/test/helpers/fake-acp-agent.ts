/**
 * A minimal ACP agent speaking newline-delimited JSON-RPC on stdio, for tests
 * that need the real acpx runtime rather than a mock of it.
 *
 * `FAKE_ACP_MODEL_CONTROL` picks how it advertises models:
 * - `legacy`: the `models` field of `session/new`, switched with the legacy
 *   `session/set_model` call (no config options at all).
 * - `config`: a select config option whose id is `model_select`, not `model`.
 * `FAKE_ACP_UPDATES` is a JSON list of session updates sent during each prompt.
 * Every request it receives is appended to `FAKE_ACP_LOG` as one JSON line.
 */

import { appendFileSync } from 'node:fs'

const control = process.env.FAKE_ACP_MODEL_CONTROL ?? 'legacy'
const logPath = process.env.FAKE_ACP_LOG
const updates = JSON.parse(process.env.FAKE_ACP_UPDATES ?? '[]') as unknown[]
let currentModel = 'model-a'
const models = [
  { modelId: 'model-a', name: 'Model A' },
  { modelId: 'model-b', name: 'Model B' },
]

function configOptions() {
  return [
    {
      id: 'model_select',
      name: 'Model',
      category: 'model',
      type: 'select',
      currentValue: currentModel,
      options: models.map((model) => ({
        value: model.modelId,
        name: model.name,
      })),
    },
  ]
}

function sessionState() {
  return control === 'legacy'
    ? { models: { currentModelId: currentModel, availableModels: models } }
    : { configOptions: configOptions() }
}

function send(message: unknown): void {
  process.stdout.write(`${JSON.stringify(message)}\n`)
}

function handle(method: string, params: Record<string, unknown>): unknown {
  switch (method) {
    case 'initialize':
      return {
        protocolVersion: 1,
        agentCapabilities: { loadSession: false },
        authMethods: [],
      }
    case 'session/new':
      return { sessionId: 'fake-session', ...sessionState() }
    case 'session/set_model':
      if (control !== 'legacy') throw new Error('Method not found')
      currentModel = String(params.modelId)
      return {}
    case 'session/set_config_option':
      if (control !== 'config' || params.configId !== 'model_select') {
        throw new Error(`Unknown config option ${String(params.configId)}`)
      }
      currentModel = String(params.value)
      return { configOptions: configOptions() }
    case 'session/set_mode':
      return {}
    case 'session/prompt':
      for (const update of updates) {
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: { sessionId: params.sessionId, update },
        })
      }
      return { stopReason: 'end_turn' }
    case 'session/close':
      return {}
    default:
      throw Object.assign(new Error(`Method not found: ${method}`), {
        code: -32601,
      })
  }
}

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
        `${JSON.stringify({ method: message.method, params: message.params })}\n`,
      )
    }
    if (message.id === undefined) continue
    try {
      send({
        jsonrpc: '2.0',
        id: message.id,
        result: handle(message.method, message.params ?? {}),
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

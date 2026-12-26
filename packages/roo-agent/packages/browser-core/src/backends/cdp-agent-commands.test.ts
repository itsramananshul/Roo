import { afterEach, beforeEach, expect, it } from 'bun:test'
import { actingFor, currentActor } from '../core/actor'
import type { AgentCommand } from '../core/connection'
import { CdpBackend } from './cdp'

class FakeSocket {
  static last: FakeSocket
  onopen: (() => void) | null = null
  onclose: (() => void) | null = null
  onmessage: ((event: { data: string }) => void) | null = null
  sent: Array<{ id: number; method: string; sessionId?: string }> = []

  constructor(readonly url: string) {
    FakeSocket.last = this
    queueMicrotask(() => this.onopen?.())
  }

  send(data: string): void {
    this.sent.push(JSON.parse(data))
  }

  close(): void {}

  emit(message: unknown): void {
    this.onmessage?.({ data: JSON.stringify(message) })
  }
}

const originalFetch = globalThis.fetch
const originalWebSocket = globalThis.WebSocket
const actor = { id: 'agent', acting: true }
let backend: CdpBackend

beforeEach(async () => {
  const found = { webSocketDebuggerUrl: 'ws://127.0.0.1:1/devtools/browser/x' }
  globalThis.fetch = (async () =>
    new Response(JSON.stringify(found))) as unknown as typeof fetch
  globalThis.WebSocket = FakeSocket as unknown as typeof WebSocket
  backend = new CdpBackend({ port: 1, exitOnReconnectFailure: false })
  await backend.connect()
})

afterEach(async () => {
  await backend.disconnect()
  globalThis.fetch = originalFetch
  globalThis.WebSocket = originalWebSocket
})

const last = () => FakeSocket.last.sent.at(-1)

it("tells of an agent's commands, however sent, and waits before sending", async () => {
  const seen: AgentCommand[] = []
  const ready = Promise.withResolvers<void>()
  backend.watchAgentCommands((command) => {
    seen.push(command)
    return ready.promise
  })
  const sends = [
    () => backend.session('S').Page.navigate({ url: 'https://a.example' }),
    () => backend.rawSend('Page.navigate', { url: 'https://b.example' }, 'S'),
  ]
  for (const send of sends) {
    const before = FakeSocket.last.sent.length
    const result = actingFor(actor, send)
    await Bun.sleep(1)
    if (seen.length === 1) {
      expect(FakeSocket.last.sent).toHaveLength(before)
      ready.resolve()
      await Bun.sleep(1)
    }
    expect(last()?.method).toBe('Page.navigate')
    FakeSocket.last.emit({ id: last()?.id, result: { frameId: 'F' } })
    await result
    expect(await seen.at(-1)?.answer).toEqual({ frameId: 'F' })
  }
  expect(seen.map((command) => command.params().url)).toEqual([
    'https://a.example',
    'https://b.example',
  ])
  expect(seen[0]).toMatchObject({
    actor,
    method: 'Page.navigate',
    sessionId: 'S',
  })
})

it("tells nothing of Roo's own commands, also when an event sets them off", async () => {
  const seen: string[] = []
  backend.watchAgentCommands(({ method }) => {
    seen.push(method)
    return undefined
  })
  backend
    .session('S')
    .Page.enable()
    .catch(() => {})
  let during: unknown = 'not called'
  backend.Target.on('targetCreated', () => {
    during = currentActor()
  })
  actingFor(actor, () =>
    FakeSocket.last.emit({ method: 'Target.targetCreated', params: {} }),
  )
  expect(during).toBeUndefined()
  expect(seen).toEqual([])
})

it('hands a failure to the sender', async () => {
  backend.watchAgentCommands(() => undefined)
  const result = actingFor(actor, () => backend.session('S').Page.reload())
  await Bun.sleep(1)
  const error = { code: -1, message: 'no page' }
  FakeSocket.last.emit({ id: last()?.id, error })
  await expect(result).rejects.toThrow('no page')
})

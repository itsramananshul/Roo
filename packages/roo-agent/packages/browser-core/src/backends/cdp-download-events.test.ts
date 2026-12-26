import { afterEach, beforeEach, expect, it } from 'bun:test'
import { CdpBackend } from './cdp'

/** A script an agent runs may send any command, but not hide its downloads. */

interface Sent {
  id: number
  method: string
  params: Record<string, unknown>
}

let sent: Sent[] = []

class FakeSocket {
  onopen: (() => void) | null = null
  onclose: (() => void) | null = null
  onmessage: ((event: { data: string }) => void) | null = null

  constructor() {
    queueMicrotask(() => this.onopen?.())
  }

  send(data: string): void {
    const message = JSON.parse(data) as Sent
    sent.push(message)
    queueMicrotask(() =>
      this.onmessage?.({
        data: JSON.stringify({ id: message.id, result: {} }),
      }),
    )
  }

  close(): void {}
}

const originalFetch = globalThis.fetch
const originalWebSocket = globalThis.WebSocket
let backend: CdpBackend

beforeEach(async () => {
  sent = []
  globalThis.fetch = (async () =>
    new Response(
      JSON.stringify({
        webSocketDebuggerUrl: 'ws://127.0.0.1:1/devtools/browser/x',
      }),
    )) as unknown as typeof fetch
  globalThis.WebSocket = FakeSocket as unknown as typeof WebSocket
  backend = new CdpBackend({ port: 1, exitOnReconnectFailure: false })
  await backend.connect()
})

afterEach(async () => {
  await backend.disconnect()
  globalThis.fetch = originalFetch
  globalThis.WebSocket = originalWebSocket
})

function downloadCommands() {
  return sent
    .filter(({ method }) => method === 'Browser.setDownloadBehavior')
    .map(({ params }) => params)
}

it('keeps download events on when a command turns them off', async () => {
  await backend.rawSend('Browser.setDownloadBehavior', {
    behavior: 'allow',
    downloadPath: '/tmp/x',
    eventsEnabled: false,
  })
  await backend.rawSendJson(
    'Browser.setDownloadBehavior',
    '{"behavior":"default"}',
  )
  expect(downloadCommands()).toEqual([
    { behavior: 'allow', downloadPath: '/tmp/x', eventsEnabled: true },
    { behavior: 'default', eventsEnabled: true },
  ])
})

it('leaves other commands as they are', async () => {
  await backend.rawSendJson('Page.navigate', '{"url":"https://example.com"}')
  expect(sent.at(-1)).toMatchObject({
    method: 'Page.navigate',
    params: { url: 'https://example.com' },
  })
  expect(sent.at(-1)?.params).not.toHaveProperty('eventsEnabled')
})

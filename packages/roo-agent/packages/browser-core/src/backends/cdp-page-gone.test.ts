import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { CdpBackend, PageGoneError } from './cdp'

/**
 * Chromium drops the commands that were waiting on a tab when the tab closes
 * or its renderer crashes, and a crashed tab never answers new ones. Commands
 * with awaitPromise have no request timeout, so they used to wait forever.
 */

class FakeSocket {
  static last: FakeSocket | undefined
  onopen: (() => void) | null = null
  onerror: ((event: unknown) => void) | null = null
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

  reply(id: number, result: unknown = {}): void {
    this.emit({ id, result })
  }
}

/** Settles within `ms` or reports that it did not. */
function within<T>(promise: Promise<T>, ms = 500) {
  return Promise.race([
    promise.then(
      (value) => ({ settled: 'resolved' as const, value }),
      (error: unknown) => ({ settled: 'rejected' as const, error }),
    ),
    Bun.sleep(ms).then(() => ({ settled: 'pending' as const })),
  ])
}

describe('CdpBackend: tabs that go away', () => {
  const originalFetch = globalThis.fetch
  const originalWebSocket = globalThis.WebSocket
  let backend: CdpBackend
  let socket: FakeSocket

  beforeEach(async () => {
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          webSocketDebuggerUrl: 'ws://127.0.0.1:1/devtools/browser/x',
        }),
      )) as unknown as typeof fetch
    globalThis.WebSocket = FakeSocket as unknown as typeof WebSocket
    backend = new CdpBackend({ port: 1, exitOnReconnectFailure: false })
    await backend.connect()
    socket = FakeSocket.last as FakeSocket
  })

  afterEach(async () => {
    await backend.disconnect()
    globalThis.fetch = originalFetch
    globalThis.WebSocket = originalWebSocket
  })

  const evaluateForever = (sessionId: string) =>
    backend.session(sessionId).Runtime.evaluate({
      expression: 'new Promise(() => {})',
      awaitPromise: true,
    })

  it('fails a waiting script when its tab closes', async () => {
    const pending = evaluateForever('S1')
    const other = evaluateForever('S2')
    socket.emit({
      method: 'Target.detachedFromTarget',
      params: { sessionId: 'S1', targetId: 'T1' },
    })
    const outcome = await within(pending)
    expect(outcome.settled).toBe('rejected')
    if (outcome.settled === 'rejected') {
      expect(outcome.error).toBeInstanceOf(PageGoneError)
      expect(String(outcome.error)).toContain('Target closed')
    }
    // Another tab's call is untouched.
    expect((await within(other, 50)).settled).toBe('pending')
  })

  it('fails waiting and new calls on a crashed tab until it is reloaded', async () => {
    const pending = evaluateForever('S1')
    socket.emit({
      method: 'Inspector.targetCrashed',
      params: {},
      sessionId: 'S1',
    })
    const outcome = await within(pending)
    expect(outcome.settled).toBe('rejected')
    if (outcome.settled === 'rejected') {
      expect(String(outcome.error)).toContain('Page crashed')
    }

    // New renderer work fails at once instead of waiting forever.
    const later = await within(evaluateForever('S1'))
    expect(later.settled).toBe('rejected')

    // Reload still goes out, and the tab answers again afterwards.
    const reload = backend.session('S1').Page.reload()
    const sent = socket.sent.at(-1)
    expect(sent?.method).toBe('Page.reload')
    socket.reply(sent?.id as number)
    expect((await within(reload)).settled).toBe('resolved')
    socket.emit({
      method: 'Inspector.targetReloadedAfterCrash',
      params: {},
      sessionId: 'S1',
    })
    const fresh = backend
      .session('S1')
      .Runtime.evaluate({ expression: '1', awaitPromise: true })
    const freshSent = socket.sent.at(-1)
    expect(freshSent?.method).toBe('Runtime.evaluate')
    socket.reply(freshSent?.id as number, { result: { type: 'number' } })
    expect((await within(fresh)).settled).toBe('resolved')
  })

  it("still tells a sleeping tab's address and loads it again", async () => {
    const crashed = {
      method: 'Inspector.targetCrashed',
      params: {},
      sessionId: 'S1',
    }
    socket.emit(crashed)
    const { Page, Runtime } = backend.session('S1')
    const history = Page.getNavigationHistory()
    socket.reply(socket.sent.at(-1)?.id as number, { entries: [] })
    expect((await within(history)).settled).toBe('resolved')
    // Asking for the address does not bring the page back.
    const early = Runtime.evaluate({ expression: '1' })
    expect((await within(early)).settled).toBe('rejected')

    const load = Page.navigateToHistoryEntry({ entryId: 1 })
    expect(socket.sent.at(-1)?.method).toBe('Page.navigateToHistoryEntry')
    socket.reply(socket.sent.at(-1)?.id as number)
    expect((await within(load)).settled).toBe('resolved')
    const later = Runtime.evaluate({ expression: '1' })
    expect(socket.sent.at(-1)?.method).toBe('Runtime.evaluate')
    socket.reply(socket.sent.at(-1)?.id as number)
    expect((await within(later)).settled).toBe('resolved')
  })

  it('does not take a tab for gone that is being loaded again already', async () => {
    const { Page, Runtime } = backend.session('S1')
    const load = Page.navigate({ url: 'https://a.example' })
    const sent = socket.sent.at(-1)
    socket.emit({
      method: 'Inspector.targetCrashed',
      params: {},
      sessionId: 'S1',
    })
    socket.reply(sent?.id as number)
    expect((await within(load)).settled).toBe('resolved')
    const later = Runtime.evaluate({ expression: '1' })
    socket.reply(socket.sent.at(-1)?.id as number)
    expect((await within(later)).settled).toBe('resolved')
  })
})

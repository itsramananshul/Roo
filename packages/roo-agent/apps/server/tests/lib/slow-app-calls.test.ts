/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { appCallTiming, SlowAppCalls } from '../../src/lib/slow-app-calls'

const { checkInMs } = appCallTiming
beforeAll(() => {
  appCallTiming.checkInMs = 20
})
afterAll(() => {
  appCallTiming.checkInMs = checkInMs
})

type Result = { content: { type: 'text'; text: string }[] }

/** An app that answers when told to, and an agent that hears after 20 ms. */
function app() {
  const calls = new SlowAppCalls()
  const started: Array<{
    signal: AbortSignal
    answer: (text: string) => void
    fail: (error: Error) => void
  }> = []
  const stop = new AbortController()
  const send = async (
    args: Record<string, unknown> = { to: 'Bob' },
    options: { caller?: string; signal?: AbortSignal } = {},
  ) => {
    const { content } = await calls.run<Result>({
      caller: options.caller ?? 'chat-1',
      tool: 'send_mail',
      args,
      signal: options.signal,
      stop: stop.signal,
      start: (signal) =>
        new Promise((resolve, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason))
          started.push({
            signal,
            answer: (text) => resolve({ content: [{ type: 'text', text }] }),
            fail: reject,
          })
        }),
    })
    return content.map(({ text }) => text)
  }
  return { send, started, stop }
}

describe('a call to a connected app that does not answer', () => {
  it('is reported back, goes on, and is not started twice', async () => {
    const { send, started } = app()
    const [report] = await send({ to: 'Bob', text: 'hi' })
    expect(report).toStartWith('No answer from the app yet')
    expect(report).toContain('make exactly the same call again')
    expect(started[0]?.signal.aborted).toBe(false)

    // Still nothing; the order of the arguments does not matter.
    expect((await send({ text: 'hi', to: 'Bob' }))[0]).toStartWith('No answer')
    const waiting = send({ to: 'Bob', text: 'hi' })
    started[0]?.answer('sent')
    expect(await waiting).toEqual(['sent'])
    expect(started).toHaveLength(1)

    // Answered, so the same mail once more is a new one.
    void send({ to: 'Bob', text: 'hi' })
    expect(started).toHaveLength(2)
  })

  it('keeps an answer that came while nobody waited', async () => {
    const { send, started } = app()
    await send()
    started[0]?.answer('sent')
    await Bun.sleep(5)
    const [answer, note] = await send()
    expect(answer).toBe('sent')
    expect(note).toStartWith('This answers the call from')
    expect(started).toHaveLength(1)
  })

  it('tells when the connection turned out to be lost', async () => {
    const { send, started } = app()
    await send()
    started[0]?.fail(new Error('Connection closed'))
    await Bun.sleep(5)
    await expect(send()).rejects.toThrow('Connection closed')
    expect(started).toHaveLength(1)
  })

  it('does not stand in for another call or another chat', async () => {
    const { send, started } = app()
    await send({ to: 'Bob' })
    await Promise.all([
      send({ to: 'Eve' }),
      send({ to: 'Bob' }, { caller: 'chat-2' }),
    ])
    expect(started).toHaveLength(3)
  })

  it('ends on Stop, waited for or not', async () => {
    const { send, started, stop } = app()
    await send()
    const waiting = send({ to: 'Eve' })
    stop.abort(new Error('stopped'))
    await expect(waiting).rejects.toThrow('stopped')
    expect(started.map(({ signal }) => signal.aborted)).toEqual([true, true])
  })

  it('is let go of by the agent only while it waits', async () => {
    const { send, started } = app()
    const turn = new AbortController()
    await send(undefined, { signal: turn.signal })
    turn.abort()
    expect(started[0]?.signal.aborted).toBe(false)
  })
})

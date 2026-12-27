import { beforeEach, describe, expect, it } from 'bun:test'
import {
  CLAUDE,
  connected,
  mountSession,
  resetServer,
  server,
} from './chat-session.test-harness'

const { selectedTextStorage } = await import(
  '@/lib/selected-text/selectedTextStorage'
)

beforeEach(resetServer)

function selection(text: string, timestamp = 1) {
  return {
    text,
    pageUrl: 'https://a.test/',
    pageTitle: 'A',
    tabId: 7,
    timestamp,
  }
}

function heldReply() {
  let finish = () => {}
  server.answer = () => {
    const stream = new TransformStream<Uint8Array, Uint8Array>()
    const writer = stream.writable.getWriter()
    const send = (chunk: object) =>
      writer.write(
        new TextEncoder().encode(`data: ${JSON.stringify(chunk)}\n\n`),
      )
    void send({ type: 'start', messageId: 'r1' })
    void send({ type: 'text-start', id: 't' })
    void send({ type: 'text-delta', id: 't', delta: 'ok' })
    finish = () => {
      void send({ type: 'text-end', id: 't' })
      void send({ type: 'finish' })
      void writer.close()
    }
    return new Response(stream.readable, {
      headers: { 'Content-Type': 'text/event-stream' },
    })
  }
  return () => finish()
}

describe('selected text while a reply is working', () => {
  it('keeps a newer selection on the same tab when the reply finishes', async () => {
    connected.defaultId = CLAUDE.id
    await selectedTextStorage.setValue({ '7': selection('FIRST selection') })
    const finish = heldReply()
    const panel = await mountSession()
    await panel.settle()
    await panel.run((s) => s.sendMessage({ text: 'explain this' }))
    expect(server.turns[0]).toMatchObject({ selectedText: 'FIRST selection' })

    await panel.run(async () => {
      await selectedTextStorage.setValue({
        '7': selection('SECOND selection', 2),
      })
    })
    await panel.run(() => finish())
    await panel.settle()

    expect((await selectedTextStorage.getValue())['7']?.text).toBe(
      'SECOND selection',
    )
    await panel.run((s) => s.sendMessage({ text: 'now this' }))
    expect(server.turns[1]).toMatchObject({
      selectedText: 'SECOND selection',
    })
    await panel.unmount()
  })

  it('keeps the sent selection cleared when it has not changed', async () => {
    await selectedTextStorage.setValue({ '7': selection('FIRST selection') })
    const finish = heldReply()
    const panel = await mountSession()
    await panel.settle()
    await panel.run((s) => s.sendMessage({ text: 'explain this' }))
    await panel.run(() => finish())
    await panel.settle()

    expect((await selectedTextStorage.getValue())['7']).toBeUndefined()
    await panel.unmount()
  })
})

import { describe, expect, it } from 'bun:test'
import { stallGuard, watchActivity } from './streamKeepalive'

describe('watchActivity', () => {
  it('reports every chunk, comment pings included, and passes them through', async () => {
    let seen = 0
    const source = new ReadableStream<string>({
      start(controller) {
        controller.enqueue(': ping\n\n')
        controller.enqueue('data: {}\n\n')
        controller.close()
      },
    })
    const chunks: string[] = []
    for await (const chunk of source.pipeThrough(
      watchActivity<string>(() => {
        seen += 1
      }),
    )) {
      chunks.push(chunk)
    }
    expect(seen).toBe(2)
    expect(chunks).toEqual([': ping\n\n', 'data: {}\n\n'])
  })
})

describe('stallGuard', () => {
  function fakeClock() {
    let now = 0
    let tick: (() => void) | undefined
    return {
      clock: {
        now: () => now,
        every: (_ms: number, run: () => void) => {
          tick = run
          return () => {
            tick = undefined
          }
        },
      },
      advance(ms: number) {
        now += ms
        tick?.()
      },
    }
  }

  it('aborts a stream that went quiet and leaves a live one alone', () => {
    const time = fakeClock()
    const controller = new AbortController()
    const guard = stallGuard(controller, 45_000, time.clock)

    time.advance(30_000)
    guard.touch()
    time.advance(30_000)
    expect(controller.signal.aborted).toBe(false)

    time.advance(20_000)
    expect(controller.signal.aborted).toBe(true)
  })

  it('stops watching when told to', () => {
    const time = fakeClock()
    const controller = new AbortController()
    stallGuard(controller, 45_000, time.clock).stop()
    time.advance(100_000)
    expect(controller.signal.aborted).toBe(false)
  })
})

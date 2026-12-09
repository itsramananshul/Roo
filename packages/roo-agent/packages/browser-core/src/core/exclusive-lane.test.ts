import { describe, expect, it } from 'bun:test'
import { ExclusiveLane, ExclusiveLaneBusyError } from './exclusive-lane'

const tick = () => new Promise((resolve) => setTimeout(resolve, 1))

describe('ExclusiveLane', () => {
  it('runs work one at a time, in arrival order', async () => {
    const lane = new ExclusiveLane('test')
    const log: string[] = []
    let inside = 0
    let maxInside = 0
    const job = (name: string) =>
      lane.run(async () => {
        inside++
        maxInside = Math.max(maxInside, inside)
        log.push(`start ${name}`)
        await tick()
        log.push(`end ${name}`)
        inside--
        return name
      })
    const results = await Promise.all(['a', 'b', 'c', 'd'].map(job))
    expect(results).toEqual(['a', 'b', 'c', 'd'])
    expect(maxInside).toBe(1)
    expect(log).toEqual([
      'start a',
      'end a',
      'start b',
      'end b',
      'start c',
      'end c',
      'start d',
      'end d',
    ])
    expect(lane.busy).toBe(false)
  })

  it('frees the lane when work throws', async () => {
    const lane = new ExclusiveLane('test')
    await expect(
      lane.run(async () => {
        throw new Error('boom')
      }),
    ).rejects.toThrow('boom')
    expect(lane.busy).toBe(false)
    expect(await lane.run(async () => 'next')).toBe('next')
  })

  it('gives up with a busy error after the wait limit, without running', async () => {
    const lane = new ExclusiveLane('The clipboard', 10)
    let release!: () => void
    const holding = lane.run(
      () =>
        new Promise<void>((resolve) => {
          release = resolve
        }),
    )
    let ran = false
    const waiting = lane.run(async () => {
      ran = true
    })
    await expect(waiting).rejects.toBeInstanceOf(ExclusiveLaneBusyError)
    await expect(waiting).rejects.toThrow('The clipboard is in use')
    expect(ran).toBe(false)
    release()
    await holding
    expect(lane.busy).toBe(false)
  })

  it('stops waiting when aborted and lets later callers through', async () => {
    const lane = new ExclusiveLane('test', 60_000)
    let release!: () => void
    const holding = lane.run(
      () =>
        new Promise<void>((resolve) => {
          release = resolve
        }),
    )
    const abort = new AbortController()
    const aborted = lane.run(async () => 'never', { signal: abort.signal })
    const later = lane.run(async () => 'later')
    expect(lane.waiting).toBe(2)
    abort.abort()
    await expect(aborted).rejects.toThrow()
    expect(lane.waiting).toBe(1)
    release()
    await holding
    expect(await later).toBe('later')
  })
})

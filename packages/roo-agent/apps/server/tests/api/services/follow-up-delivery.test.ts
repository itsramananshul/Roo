import { describe, expect, it } from 'bun:test'
import { ConversationRunAlreadyActiveError } from '../../../src/api/services/conversation-runs'
import { deliverLeftoverMessages } from '../../../src/api/services/follow-up-delivery'

function harness(options: {
  start?: () => Promise<void>
  liveTakes?: boolean
}) {
  const events: string[] = []
  return {
    events,
    run: (completed: boolean, reason?: 'stopped' | 'failed') =>
      deliverLeftoverMessages({
        completed,
        reason,
        startFollowUp: options.start ?? (async () => void events.push('start')),
        queueOnLiveRun: () => {
          events.push('queue')
          return options.liveTakes ?? false
        },
        keepUndelivered: (why) => void events.push(`keep:${why}`),
        warn: () => void events.push('warn'),
      }),
  }
}

describe('deliverLeftoverMessages', () => {
  it('starts a follow-up after a completed run and keeps them after a stop', async () => {
    const ok = harness({})
    await ok.run(true)
    expect(ok.events).toEqual(['start'])
    const stopped = harness({})
    await stopped.run(false)
    expect(stopped.events).toEqual(['keep:stopped'])
    const failed = harness({})
    await failed.run(false, 'failed')
    expect(failed.events).toEqual(['keep:failed'])
  })

  it('hands them to a run that became active first', async () => {
    const raced = harness({
      start: async () => {
        throw new ConversationRunAlreadyActiveError()
      },
      liveTakes: true,
    })
    await raced.run(true)
    expect(raced.events).toEqual(['queue'])
  })

  it('keeps them as undelivered when the follow-up cannot start', async () => {
    const failed = harness({
      start: async () => {
        throw new Error('model config missing')
      },
    })
    await failed.run(true)
    expect(failed.events).toEqual(['warn', 'keep:failed'])
    const gone = harness({
      start: async () => {
        throw new ConversationRunAlreadyActiveError()
      },
      liveTakes: false,
    })
    await gone.run(true)
    expect(gone.events).toEqual(['queue', 'warn', 'keep:failed'])
  })
})

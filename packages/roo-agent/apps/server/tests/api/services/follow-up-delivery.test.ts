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
    run: (completed: boolean) =>
      deliverLeftoverMessages({
        completed,
        startFollowUp: options.start ?? (async () => void events.push('start')),
        queueOnLiveRun: () => {
          events.push('queue')
          return options.liveTakes ?? false
        },
        keepUndelivered: () => void events.push('keep'),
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
    expect(stopped.events).toEqual(['keep'])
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
    expect(failed.events).toEqual(['warn', 'keep'])
    const gone = harness({
      start: async () => {
        throw new ConversationRunAlreadyActiveError()
      },
      liveTakes: false,
    })
    await gone.run(true)
    expect(gone.events).toEqual(['queue', 'warn', 'keep'])
  })
})

import { describe, expect, it } from 'bun:test'
import { WorkingGlow } from './workingGlow'

describe('WorkingGlow', () => {
  it('lights a page that loaded after the working push was sent', async () => {
    const page = setup({ working: 'chat' })

    await page.glow.sync()

    expect(page.events).toEqual(['show', 'mark'])
    expect(page.glow.conversationId).toBe('chat')
  })

  it('stays dark when the tab is not working', async () => {
    const page = setup({ working: undefined })

    await page.glow.sync()

    expect(page.events).toEqual([])
    expect(page.glow.conversationId).toBeNull()
  })

  it('restores the overlay when a still-working tab becomes visible again', async () => {
    const page = setup({ working: 'chat' })
    page.glow.receive({ conversationId: 'chat', isActive: true })
    page.glow.hidden()
    page.events.length = 0

    await page.glow.sync()

    expect(page.events).toEqual(['show', 'mark'])
  })

  it('keeps the dot while hidden and drops both when the page goes away', () => {
    const page = setup({ working: 'chat' })
    page.glow.receive({ conversationId: 'chat', isActive: true })
    page.events.length = 0

    page.glow.hidden()
    expect(page.events).toEqual(['hide'])

    page.glow.left()
    expect(page.events).toEqual(['hide', 'hide', 'unmark'])
    expect(page.glow.conversationId).toBeNull()
  })

  it('lets a push that arrives during the pull win over its answer', async () => {
    const page = setup({ working: 'chat', deferred: true })
    const syncing = page.glow.sync()
    page.glow.receive({ conversationId: 'other', isActive: true })
    page.glow.receive({ conversationId: 'other', isActive: false })
    page.events.length = 0

    page.answer()
    await syncing

    expect(page.events).toEqual([])
    expect(page.glow.conversationId).toBeNull()
  })

  it('switches off a lit page whose "off" push was lost', async () => {
    const page = setup({ working: undefined })
    page.glow.receive({ conversationId: 'chat', isActive: true })
    page.events.length = 0

    await page.glow.sync()

    expect(page.events).toEqual(['hide', 'unmark'])
    expect(page.glow.conversationId).toBeNull()
  })

  it('ignores a failed pull', async () => {
    const page = setup({ working: 'chat', fail: true })

    await page.glow.sync()

    expect(page.events).toEqual([])
  })

  it('switches off only for its own conversation and celebrates on request', () => {
    const page = setup({ working: undefined })
    page.glow.receive({ conversationId: 'chat', isActive: true })
    page.events.length = 0

    page.glow.receive({ conversationId: 'other', isActive: false })
    expect(page.events).toEqual([])

    page.glow.receive({
      conversationId: 'chat',
      isActive: false,
      showConfetti: true,
    })
    expect(page.events).toEqual(['hide', 'unmark', 'celebrate'])
  })
})

function setup(options: {
  working: string | undefined
  deferred?: boolean
  fail?: boolean
}) {
  const events: string[] = []
  let release: () => void = () => {}
  const gate = options.deferred
    ? new Promise<void>((resolve) => {
        release = resolve
      })
    : Promise.resolve()
  const glow = new WorkingGlow({
    pull: async () => {
      await gate
      if (options.fail) throw new Error('no receiver')
      return options.working
    },
    show: () => events.push('show'),
    hide: () => events.push('hide'),
    mark: () => events.push('mark'),
    unmark: () => events.push('unmark'),
    celebrate: () => events.push('celebrate'),
  })
  return { glow, events, answer: () => release() }
}

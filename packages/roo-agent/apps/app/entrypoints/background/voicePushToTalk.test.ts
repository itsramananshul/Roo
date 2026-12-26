import { beforeEach, describe, expect, it, mock } from 'bun:test'
import type { PushToTalkPhase } from '@/lib/voice/hotkeyMessages'

type Handler = (message: {
  data: { phase: PushToTalkPhase | 'held' }
  sender: { tab?: { id: number; windowId: number } }
}) => Promise<{ panel: string }>

let handle: Handler
let panelOpen = false
/** Everything that happened, in order. */
let log: string[] = []
/** Lets a test hold up the browser's answer to "is the panel open?". */
let answer: Promise<void> = Promise.resolve()

mock.module('@/lib/voice/hotkeyMessages', () => ({
  onVoiceMessage: (_name: string, handler: Handler) => {
    handle = handler
  },
}))
mock.module('@/lib/voice/pushToTalkSignal', () => ({
  pushToTalkSignalStorage: {
    setValue: async ({ phase }: { phase: string }) => {
      log.push(phase)
    },
  },
}))
mock.module('@/lib/browser/toggleSidePanel', () => ({
  isSidePanelOpen: async () => {
    await answer
    return panelOpen
  },
  openSidePanel: async () => {
    log.push('panel opens')
    panelOpen = true
    return { opened: true }
  },
  closeSidePanel: async () => {
    log.push('panel closes')
    panelOpen = false
    return { opened: false }
  },
}))
const { voicePushToTalk } = await import('./voicePushToTalk')

const send = (phase: PushToTalkPhase | 'held') =>
  handle({ data: { phase }, sender: { tab: { id: 7, windowId: 1 } } })

beforeEach(() => {
  log = []
  panelOpen = false
  answer = Promise.resolve()
  voicePushToTalk()
})

describe('push-to-talk on a page', () => {
  it('leaves a closed panel closed when a character is typed with the key', async () => {
    expect(await send('down')).toEqual({ panel: 'closed' })
    await send('cancel')
    expect(log).toEqual(['cancel'])
    expect(panelOpen).toBe(false)
  })

  it('opens a closed panel once the key has been held', async () => {
    await send('down')
    expect(await send('held')).toEqual({ panel: 'opened' })
    expect(log).toEqual(['down', 'panel opens'])
  })

  it('records at once, and only once, in an open panel', async () => {
    panelOpen = true
    expect(await send('down')).toEqual({ panel: 'open' })
    await send('held')
    await send('up')
    expect(log).toEqual(['down', 'up'])
  })

  it('closes the panel it has opened when another key follows late', async () => {
    await send('down')
    await send('held')
    await send('cancel')
    expect(log).toEqual(['down', 'panel opens', 'cancel', 'panel closes'])
  })

  it('leaves a panel the user had open when another key follows', async () => {
    panelOpen = true
    await send('down')
    await send('held')
    await send('cancel')
    expect(panelOpen).toBe(true)
  })

  it('never passes on a quick release before its press', async () => {
    panelOpen = true
    let reply = () => {}
    answer = new Promise((resolve) => {
      reply = resolve
    })
    const both = [send('down'), send('up')]
    reply()
    await Promise.all(both)
    expect(log).toEqual(['down', 'up'])
  })
})

import { afterEach, beforeEach, expect, it, jest, mock } from 'bun:test'

type Phase = 'down' | 'up' | 'cancel' | 'blur'
type Message = {
  data: { phase: Phase }
  sender: { tab: { id: number; windowId: number } }
}
let receive: (message: Message) => Promise<{ panel: string }>
let panelOpen = false
let opened = 0
let relayed: Phase[] = []

mock.module('@/lib/browser/toggleSidePanel', () => ({
  isSidePanelOpen: async () => panelOpen,
  openSidePanel: async () => {
    opened += 1
    panelOpen = true
    return { opened: true }
  },
}))
mock.module('@/lib/voice/hotkeyMessages', () => ({
  onVoiceMessage: (_type: string, handler: typeof receive) => {
    receive = handler
  },
}))
mock.module('@/lib/voice/pushToTalkSignal', () => ({
  pushToTalkSignalStorage: {
    setValue: async (signal: { phase: Phase }) => {
      relayed.push(signal.phase)
    },
  },
}))

const { voicePushToTalk } = await import('./voicePushToTalk')
const send = (phase: Phase) =>
  receive({ data: { phase }, sender: { tab: { id: 1, windowId: 1 } } })
/** Lets `ms` pass, with the promises before and after it settled. */
const pass = async (ms: number) => {
  for (let i = 0; i < 10; i++) await Promise.resolve()
  jest.advanceTimersByTime(ms)
  for (let i = 0; i < 10; i++) await Promise.resolve()
}

beforeEach(() => {
  jest.useFakeTimers()
  panelOpen = false
  opened = 0
  relayed = []
  voicePushToTalk()
})
afterEach(() => {
  jest.useRealTimers()
})

for (const end of ['cancel', 'up', 'blur'] as const) {
  it(`leaves a closed panel closed when "${end}" follows at once`, async () => {
    const down = send('down')
    await pass(100)
    await send(end)
    await pass(1000)

    expect(await down).toEqual({ panel: 'closed' })
    expect(opened).toBe(0)
    expect(relayed).toEqual([])
  })
}

it('opens a closed panel once the key has been held', async () => {
  const down = send('down')
  await pass(249)
  expect(opened).toBe(0)
  await pass(1)

  expect(await down).toEqual({ panel: 'opened' })
  await send('blur')
  expect(opened).toBe(1)
  expect(relayed).toEqual(['down', 'blur'])
})

it('starts at once in a panel that is already open', async () => {
  panelOpen = true
  expect(await send('down')).toEqual({ panel: 'open' })
  await send('cancel')
  expect(relayed).toEqual(['down', 'cancel'])
})

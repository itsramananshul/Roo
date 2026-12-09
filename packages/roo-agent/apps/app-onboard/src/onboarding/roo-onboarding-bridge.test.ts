import { afterEach, describe, expect, it } from 'bun:test'
import { MOCK_ROO_IMPORT_SOURCES } from './onboarding-v2.helpers'
import type {
  RooOnboardingState,
  RooStartImportRequest,
} from './roo-onboarding-api'
import { RooOnboardingMessage } from './roo-onboarding-api'
import { createRooOnboardingBridge } from './roo-onboarding-bridge'

const originalWindow = globalThis.window
const originalChrome = (globalThis as typeof globalThis & { chrome?: unknown })
  .chrome

function installWindow() {
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: {},
  })
}

function restoreGlobal(name: 'chrome', value: unknown) {
  if (value === undefined) {
    delete (globalThis as typeof globalThis & { chrome?: unknown })[name]
    return
  }
  Object.defineProperty(globalThis, name, {
    configurable: true,
    value,
  })
}

afterEach(() => {
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: originalWindow,
  })
  restoreGlobal('chrome', originalChrome)
})

describe('createRooOnboardingBridge', () => {
  it('sends Chromium messages through the real chrome bridge', () => {
    installWindow()
    const sent: Array<[string, unknown[] | undefined]> = []
    Object.defineProperty(globalThis, 'chrome', {
      configurable: true,
      value: {
        send(message: string, args?: unknown[]) {
          sent.push([message, args])
        },
      },
    })

    const bridge = createRooOnboardingBridge()

    bridge.pageReady()
    bridge.refreshSources()
    bridge.startImport({ sourceId: 'source-0', items: ['history'] })
    bridge.complete()

    expect(bridge.isMock).toBe(false)
    expect(sent).toEqual([
      [RooOnboardingMessage.PAGE_READY, undefined],
      [RooOnboardingMessage.REFRESH_SOURCES, undefined],
      [
        RooOnboardingMessage.START_IMPORT,
        [{ sourceId: 'source-0', items: ['history'] }],
      ],
      [RooOnboardingMessage.COMPLETE, undefined],
    ])
  })

  it('does not send an empty explicit import item request', () => {
    installWindow()
    const sent: Array<[string, unknown[] | undefined]> = []
    Object.defineProperty(globalThis, 'chrome', {
      configurable: true,
      value: {
        send(message: string, args?: unknown[]) {
          sent.push([message, args])
        },
      },
    })

    createRooOnboardingBridge().startImport({
      sourceId: 'source-0',
      items: [],
    })

    expect(sent).toEqual([])
  })

  it('installs and cleans up the window state receiver it owns', () => {
    installWindow()
    const states: RooOnboardingState[] = []
    const bridge = createRooOnboardingBridge({ chrome: null })
    const cleanup = bridge.registerReceiver((state) => states.push(state))

    expect(window.rooOnboarding).toBeDefined()
    window.rooOnboarding?.receiveState({
      apiVersion: 1,
      status: 'ready',
      sources: [],
    })
    cleanup()

    expect(states[0]?.status).toBe('ready')
    expect(window.rooOnboarding).toBeUndefined()
  })

  it('emits mock ready and import success states without chrome.send', () => {
    installWindow()
    const states: RooOnboardingState[] = []
    const bridge = createRooOnboardingBridge({
      chrome: null,
      mockTiming: 'sync',
    })
    bridge.registerReceiver((state) => states.push(state))

    bridge.pageReady()
    bridge.startImport({
      sourceId: MOCK_ROO_IMPORT_SOURCES[0].id,
      items: MOCK_ROO_IMPORT_SOURCES[0].recommendedItems,
    })

    expect(bridge.isMock).toBe(true)
    expect(states.map((state) => state.status)).toEqual([
      'detecting',
      'ready',
      'importing',
      'importing',
      'succeeded',
    ])
    expect(states.at(-1)?.progress?.completedItems).toEqual(
      MOCK_ROO_IMPORT_SOURCES[0].recommendedItems,
    )
    expect(states[2]?.progress).toMatchObject({
      currentSourceId: MOCK_ROO_IMPORT_SOURCES[0].id,
      currentSourceName: MOCK_ROO_IMPORT_SOURCES[0].displayName,
      completedSources: 0,
      totalSources: 1,
    })
    expect(states[2]?.results).toEqual([
      {
        sourceId: MOCK_ROO_IMPORT_SOURCES[0].id,
        displayName: MOCK_ROO_IMPORT_SOURCES[0].displayName,
        status: 'importing',
      },
    ])
    expect(states.at(-1)?.progress).toMatchObject({
      completedSources: 1,
      totalSources: 1,
    })
    expect(states.at(-1)?.results).toEqual([
      {
        sourceId: MOCK_ROO_IMPORT_SOURCES[0].id,
        displayName: MOCK_ROO_IMPORT_SOURCES[0].displayName,
        status: 'succeeded',
      },
    ])
  })
})

describe('native setup lifecycle', () => {
  function nativeBridge(onSend?: (message: string) => void) {
    installWindow()
    const sent: string[] = []
    const states: RooOnboardingState[] = []
    const bridge = createRooOnboardingBridge({
      chrome: {
        send(message) {
          sent.push(message)
          onSend?.(message)
        },
      },
    })
    bridge.registerReceiver((state) => states.push(state))
    const receive = (state: Partial<RooOnboardingState>) => {
      window.rooOnboarding?.receiveState({
        apiVersion: 1,
        status: 'ready',
        sources: [],
        ...state,
      })
    }
    return { bridge, sent, states, receive }
  }

  it('shows preparing before sending COMPLETE and sends completion only once', () => {
    const { bridge, sent, states } = nativeBridge((message) => {
      if (message === RooOnboardingMessage.COMPLETE) {
        expect(states.at(-1)?.setupState).toBe('preparing')
      }
    })
    bridge.complete()
    bridge.complete()
    expect(sent).toEqual([RooOnboardingMessage.COMPLETE])
    expect(states.at(-1)?.setupState).toBe('preparing')
  })

  it('keeps native synchronous failure visible after COMPLETE', () => {
    const { bridge, states } = nativeBridge((message) => {
      if (message === RooOnboardingMessage.COMPLETE) {
        window.rooOnboarding?.receiveState({
          apiVersion: 1,
          status: 'ready',
          sources: [],
          setupState: 'failed',
        })
      }
    })
    bridge.complete()
    expect(states.at(-1)?.setupState).toBe('failed')
  })

  it('allows one Retry per native setup failure and returns to preparing immediately', () => {
    const { bridge, sent, states, receive } = nativeBridge()
    bridge.retrySetup()
    receive({
      status: 'failed',
      error: { code: 'import_failed', message: 'Import failed' },
    })
    bridge.retrySetup()
    expect(sent).toEqual([])
    receive({ setupState: 'failed' })
    bridge.complete()
    expect(sent).toEqual([])
    bridge.retrySetup()
    bridge.retrySetup()
    bridge.complete()
    expect(sent).toEqual([RooOnboardingMessage.RETRY_SETUP])
    expect(states.at(-1)?.setupState).toBe('preparing')
    receive({ setupState: 'failed' })
    bridge.retrySetup()
    expect(sent).toEqual([
      RooOnboardingMessage.RETRY_SETUP,
      RooOnboardingMessage.RETRY_SETUP,
    ])
  })

  it('preserves a synchronous retry failure instead of overwriting it with preparing', () => {
    const { bridge, states, receive } = nativeBridge((message) => {
      if (message === RooOnboardingMessage.RETRY_SETUP) {
        window.rooOnboarding?.receiveState({
          apiVersion: 1,
          status: 'ready',
          sources: [],
          setupState: 'failed',
        })
      }
    })
    receive({ setupState: 'failed' })
    bridge.retrySetup()
    expect(states.at(-1)?.setupState).toBe('failed')
  })

  for (const setupState of ['preparing', 'failed', 'ready'] as const) {
    it(`restores native ${setupState} on page-ready without completing again`, () => {
      const { bridge, states, sent } = nativeBridge((message) => {
        if (message === RooOnboardingMessage.PAGE_READY) {
          window.rooOnboarding?.receiveState({
            apiVersion: 1,
            status: 'ready',
            sources: [],
            setupState,
          })
        }
      })
      bridge.pageReady()
      expect(states.at(-1)?.setupState).toBe(setupState)
      bridge.complete()
      expect(sent).toEqual([RooOnboardingMessage.PAGE_READY])
    })
  }

  it('keeps importer snapshots unchanged and tolerates legacy native states', () => {
    const { bridge, states, receive } = nativeBridge()
    const error = { code: 'import_failed', message: 'Import failed' }
    receive({ status: 'failed', error })
    expect(states.at(-1)?.setupState).toBeUndefined()
    bridge.complete()
    expect(states.at(-1)).toMatchObject({
      status: 'failed',
      error,
      setupState: 'preparing',
    })
    receive({ status: 'completed' })
    expect(states.at(-1)).toMatchObject({
      status: 'completed',
      setupState: 'preparing',
    })
  })

  it('replays the latest snapshot when React reattaches its receiver', () => {
    const { bridge, receive } = nativeBridge()
    receive({ setupState: 'failed' })
    const cleanup = bridge.registerReceiver(() => {})
    cleanup()
    const states: RooOnboardingState[] = []
    bridge.registerReceiver((state) => states.push(state))
    expect(states.at(-1)?.setupState).toBe('failed')
  })

  for (const mockSetupResult of ['preparing', 'failed', 'ready'] as const) {
    it(`mocks ${mockSetupResult} without readiness timers or navigation`, () => {
      installWindow()
      const states: RooOnboardingState[] = []
      const bridge = createRooOnboardingBridge({
        chrome: null,
        mockTiming: 'sync',
        mockSetupResult,
      })
      bridge.registerReceiver((state) => states.push(state))
      bridge.pageReady()
      states.length = 0
      bridge.complete()
      bridge.complete()
      expect(states[0]?.setupState).toBe('preparing')
      expect(states.at(-1)?.setupState).toBe(mockSetupResult)
      expect(states.every((state) => state.status === 'ready')).toBe(true)
      if (mockSetupResult === 'failed') {
        states.length = 0
        bridge.retrySetup()
        expect(states.map((state) => state.setupState)).toEqual([
          'preparing',
          'failed',
        ])
      }
    })
  }
})

describe('native import handoff', () => {
  it('locks repeated submissions before native acknowledgment and permits retry after failure', () => {
    installWindow()
    const sent: string[] = []
    const states: RooOnboardingState[] = []
    const bridge = createRooOnboardingBridge({
      chrome: {
        send(message) {
          sent.push(message)
        },
      },
    })
    bridge.registerReceiver((state) => states.push(state))
    window.rooOnboarding?.receiveState({
      apiVersion: 1,
      status: 'ready',
      sources: [...MOCK_ROO_IMPORT_SOURCES],
    })
    const request: RooStartImportRequest = {
      sourceId: MOCK_ROO_IMPORT_SOURCES[0].id,
      items: ['cookies'],
    }
    bridge.startImport(request)
    bridge.startImport(request)
    expect(sent).toEqual([RooOnboardingMessage.START_IMPORT])
    expect(states.at(-1)?.status).toBe('importing')
    expect(states.at(-1)?.progress?.completedItems).toEqual([])
    window.rooOnboarding?.receiveState({
      apiVersion: 1,
      status: 'failed',
      sources: [...MOCK_ROO_IMPORT_SOURCES],
    })
    bridge.startImport(request)
    expect(sent).toHaveLength(2)
  })

  it('preserves a synchronous native failure instead of overwriting it with pending state', () => {
    installWindow()
    const states: RooOnboardingState[] = []
    const bridge = createRooOnboardingBridge({
      chrome: {
        send() {
          window.rooOnboarding?.receiveState({
            apiVersion: 1,
            status: 'failed',
            sources: [],
            error: { code: 'import_failed', message: 'Import denied' },
          })
        },
      },
    })
    bridge.registerReceiver((state) => states.push(state))
    bridge.startImport({ sourceId: 'source-0', items: ['cookies'] })
    expect(states.map((state) => state.status)).toEqual(['importing', 'failed'])
    expect(states.at(-1)?.error?.message).toBe('Import denied')
  })
})

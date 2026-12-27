import { afterAll, beforeEach, expect, it, mock } from 'bun:test'

let stored: unknown = null
let version = '0.0.200'
let statusBody: Record<string, unknown> = {}
const createdAlarms: Array<{ name: string; info: unknown }> = []
const alarmListeners: Array<(alarm: { name: string }) => void> = []
const startupListeners: Array<() => void> = []

mock.module('@/lib/updates/update-notice-storage', () => ({
  updateNoticeStorage: {
    getValue: async () => stored,
    setValue: async (value: unknown) => {
      stored = value
    },
  },
}))
mock.module('@/lib/browser/helpers', () => ({
  getAgentServerUrl: async () => 'http://127.0.0.1:1',
}))

const realFetch = globalThis.fetch
globalThis.fetch = (async () =>
  Response.json(statusBody)) as unknown as typeof fetch
afterAll(() => {
  globalThis.fetch = realFetch
})

;(globalThis as unknown as { chrome: unknown }).chrome = {
  runtime: {
    getManifest: () => ({ version }),
    onStartup: {
      addListener: (listener: () => void) => startupListeners.push(listener),
    },
  },
  alarms: {
    get: async () => undefined,
    create: async (name: string, info: unknown) => {
      createdAlarms.push({ name, info })
    },
    onAlarm: {
      addListener: (listener: (alarm: { name: string }) => void) =>
        alarmListeners.push(listener),
    },
  },
}

const { updateChecks } = await import('./updateChecks')

beforeEach(() => {
  stored = null
  version = '0.0.200'
  statusBody = {}
  createdAlarms.length = 0
  alarmListeners.length = 0
  startupListeners.length = 0
})

it('drops a saved update notice for the version now running', async () => {
  stored = {
    latest: '0.0.200',
    current: '0.0.199',
    checkedAt: '2026-12-09T00:00:00.000Z',
  }
  updateChecks()
  await Bun.sleep(5)
  expect(stored).toBeNull()
})

it('keeps a saved notice for a newer version', async () => {
  const notice = {
    latest: '0.0.201',
    current: '0.0.200',
    checkedAt: '2026-12-09T00:00:00.000Z',
  }
  stored = notice
  updateChecks()
  await Bun.sleep(5)
  expect(stored).toEqual(notice)
})

it('clears a notice for the running version and retries a failed startup check', async () => {
  stored = {
    latest: '0.0.201',
    current: '0.0.200',
    checkedAt: '2026-12-09T00:00:00.000Z',
  }
  version = '0.0.200'
  statusBody = {
    current: '0.0.201',
    latest: null,
    available: null,
    error: 'Could not reach GitHub',
    errorKind: 'offline',
    install: { supported: true },
  }
  updateChecks()
  await Bun.sleep(5)
  alarmListeners[0]?.({ name: 'roo-update-check-startup' })
  await Bun.sleep(20)
  expect(stored).toBeNull()
  expect(
    createdAlarms.some((alarm) => alarm.name === 'roo-update-check-startup'),
  ).toBe(true)
})

import { beforeEach, expect, it, mock } from 'bun:test'

let stored: unknown = null
let version = '0.0.200'
const createdAlarms: string[] = []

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

;(globalThis as unknown as { chrome: unknown }).chrome = {
  runtime: {
    getManifest: () => ({ version }),
    onStartup: { addListener: () => {} },
  },
  alarms: {
    get: async () => undefined,
    create: async (name: string) => {
      createdAlarms.push(name)
    },
    onAlarm: { addListener: () => {} },
  },
}

const { updateChecks } = await import('./updateChecks')

beforeEach(() => {
  stored = null
  version = '0.0.200'
  createdAlarms.length = 0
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

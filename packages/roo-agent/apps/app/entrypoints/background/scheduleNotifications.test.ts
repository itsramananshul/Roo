import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { notificationTarget } from './scheduleNotifications'

const original = Reflect.get(globalThis, 'chrome')

beforeEach(() => {
  Reflect.set(globalThis, 'chrome', {
    runtime: { getURL: (path: string) => `chrome-extension://roo${path}` },
  })
})

afterEach(() => {
  if (original === undefined) Reflect.deleteProperty(globalThis, 'chrome')
  else Reflect.set(globalThis, 'chrome', original)
})

describe('notification targets', () => {
  it('opens the watches tab for a grouped watch notification', () => {
    expect(notificationTarget('page-watches-changed:1700000000000')).toBe(
      'chrome-extension://roo/app.html#/scheduled?tab=watches',
    )
  })

  it('still opens one watch for a single-watch notification', () => {
    expect(notificationTarget('page-watch-changed:w1:c1')).toBe(
      'chrome-extension://roo/app.html#/scheduled?tab=watches&watch=w1',
    )
  })
})

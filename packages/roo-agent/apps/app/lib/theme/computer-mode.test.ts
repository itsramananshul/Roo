import { afterEach, describe, expect, it, jest } from 'bun:test'
import appConfig from '../../wxt.config'
import { reportComputerMode } from './computer-mode'

const scope = globalThis as unknown as Record<string, unknown>
const before = { window: scope.window, localStorage: scope.localStorage }

afterEach(() => {
  jest.useRealTimers()
  for (const [name, value] of Object.entries(before)) {
    if (value === undefined) delete scope[name]
    else scope[name] = value
  }
})

describe('computer-mode', () => {
  it('has the permission its hidden page needs', () => {
    const { permissions } = appConfig.manifest as { permissions: string[] }
    expect(permissions).toContain('offscreen')
  })

  it('writes the computer’s mode at once and only when it changes', () => {
    jest.useFakeTimers()
    const query = { matches: true }
    const writes: string[] = []
    let saved: string | null = null
    scope.window = { matchMedia: () => query }
    scope.localStorage = {
      getItem: () => saved,
      setItem: (_key: string, value: string) => {
        saved = value
        writes.push(value)
      },
    }
    reportComputerMode()
    expect(writes).toEqual(['true'])
    jest.advanceTimersByTime(5000)
    expect(writes).toEqual(['true'])
    query.matches = false
    jest.advanceTimersByTime(1000)
    expect(writes).toEqual(['true', 'false'])
    jest.clearAllTimers()
  })
})

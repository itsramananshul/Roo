import { describe, expect, it } from 'bun:test'
import {
  isReservedWatchTarget,
  normalizeWatchUrl,
  reserveWatchLoopbackPort,
} from '../../../src/lib/watches/watch-input'

describe('Roo API is not watchable', () => {
  it('refuses loopback URLs on the reserved server port, keeps other local ports', () => {
    reserveWatchLoopbackPort(59216)
    expect(normalizeWatchUrl('http://127.0.0.1:59216/memory/notes')).toBeNull()
    expect(normalizeWatchUrl('http://localhost:59216/search?q=a')).toBeNull()
    expect(normalizeWatchUrl('http://[::1]:59216/conversations')).toBeNull()
    expect(normalizeWatchUrl('http://localhost:3000/')).toBe(
      'http://localhost:3000/',
    )
    expect(isReservedWatchTarget('https://example.com:59216/')).toBe(false)
  })
})

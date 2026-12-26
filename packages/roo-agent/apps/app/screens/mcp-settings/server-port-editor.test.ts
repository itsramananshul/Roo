import { describe, expect, it } from 'bun:test'
import {
  changeProxyPort,
  PROXY_PORT_MAX,
  PROXY_PORT_MIN,
  parseProxyPort,
} from './server-port-editor.helpers'

describe('changeProxyPort', () => {
  const steps = (healthy: boolean, current: number | null = 9100) => {
    const written: number[] = []
    return {
      written,
      readPort: async () => current,
      writePort: async (port: number) => {
        written.push(port)
        return true
      },
      waitUntilHealthy: async () => healthy,
    }
  }

  it('keeps the new port once the server answers on it', async () => {
    const s = steps(true)
    expect(await changeProxyPort(9555, s)).toBe(true)
    expect(s.written).toEqual([9555])
  })

  // Every page and every app connected from it would get the dead address.
  it('puts the old port back when nothing answers on the new one', async () => {
    const s = steps(false)
    expect(await changeProxyPort(9555, s)).toBe(false)
    expect(s.written).toEqual([9555, 9100])
  })

  it('writes no made-up port back when the old one is unknown', async () => {
    const s = steps(false, null)
    expect(await changeProxyPort(9555, s)).toBe(false)
    expect(s.written).toEqual([9555])
  })
})

describe('parseProxyPort', () => {
  it('accepts a valid in-range port', () => {
    expect(parseProxyPort('9004')).toEqual({ ok: true, port: 9004 })
  })

  it('accepts the inclusive boundaries', () => {
    expect(parseProxyPort(String(PROXY_PORT_MIN))).toEqual({
      ok: true,
      port: 9000,
    })
    expect(parseProxyPort(String(PROXY_PORT_MAX))).toEqual({
      ok: true,
      port: 9999,
    })
  })

  it('rejects ports outside the range with a message naming the bounds', () => {
    const low = parseProxyPort('8999')
    const high = parseProxyPort('10000')
    expect(low.ok).toBe(false)
    expect(high.ok).toBe(false)
    if (!low.ok) {
      expect(low.error).toContain('9000')
      expect(low.error).toContain('9999')
    }
    if (!high.ok) {
      expect(high.error).toContain('9000')
      expect(high.error).toContain('9999')
    }
  })

  it('rejects empty or whitespace-only input', () => {
    expect(parseProxyPort('').ok).toBe(false)
    expect(parseProxyPort('   ').ok).toBe(false)
  })

  it('rejects non-numeric input', () => {
    expect(parseProxyPort('90a4').ok).toBe(false)
    expect(parseProxyPort('abc').ok).toBe(false)
  })

  it('rejects non-integer input instead of truncating', () => {
    expect(parseProxyPort('9000.5').ok).toBe(false)
  })

  it('trims surrounding whitespace', () => {
    expect(parseProxyPort('  9100 ')).toEqual({ ok: true, port: 9100 })
  })
})

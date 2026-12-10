import { describe, expect, it } from 'bun:test'
import { LanListeners } from '../../src/api/lan-listeners'

function fakeListeners(addresses: string[]) {
  const started: string[] = []
  const stopped: string[] = []
  const lan = new LanListeners({
    port: 9100,
    lanAddresses: () => addresses,
    listen: (hostname) => {
      started.push(hostname)
      return { stop: () => stopped.push(hostname) }
    },
  })
  return { lan, started, stopped }
}

describe('LanListeners', () => {
  it('opens nothing while phone control is off', () => {
    const { lan, started } = fakeListeners(['192.168.1.5'])
    lan.sync(false)
    expect(started).toEqual([])
    expect(lan.listening()).toEqual([])
  })

  it('listens on each LAN address while on, once each', () => {
    const { lan, started } = fakeListeners(['192.168.1.5', '10.0.0.2'])
    lan.sync(true)
    lan.sync(true)
    expect(started).toEqual(['192.168.1.5', '10.0.0.2'])
  })

  it('closes every listener when turned off', () => {
    const { lan, stopped } = fakeListeners(['192.168.1.5'])
    lan.sync(true)
    lan.sync(false)
    expect(stopped).toEqual(['192.168.1.5'])
    expect(lan.listening()).toEqual([])
  })

  it('follows a changed network address', () => {
    const addresses = ['192.168.1.5']
    const { lan, started, stopped } = fakeListeners(addresses)
    lan.sync(true)
    addresses.splice(0, 1, '192.168.1.9')
    lan.sync(true)
    expect(started).toEqual(['192.168.1.5', '192.168.1.9'])
    expect(stopped).toEqual(['192.168.1.5'])
  })

  it('keeps going when one address cannot be bound', () => {
    const lan = new LanListeners({
      port: 9100,
      lanAddresses: () => ['192.168.1.5', '10.0.0.2'],
      listen: (hostname) => {
        if (hostname === '192.168.1.5') throw new Error('in use')
        return { stop: () => {} }
      },
    })
    lan.sync(true)
    expect(lan.listening()).toEqual(['10.0.0.2'])
  })
})

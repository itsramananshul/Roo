import { describe, expect, test } from 'bun:test'
import {
  lanAddressesFrom,
  PAIRING_TTL_MS,
  RemoteService,
} from '../../../src/lib/remote/remote-service'
import type {
  AddRemoteDeviceInput,
  RemoteDevice,
  RemoteSettings,
  RemoteStore,
} from '../../../src/lib/remote/remote-store'

/** In-memory stand-in with the same contract the service relies on. */
function createStore(initiallyEnabled = false) {
  const state = {
    settings: { enabled: initiallyEnabled } as RemoteSettings,
    devices: [] as Array<
      RemoteDevice & { tokenHash: string; revokedAt: number | null }
    >,
    touched: [] as string[],
  }

  const store: RemoteStore = {
    getSettings: async () => state.settings,
    updateSettings: async (patch) => {
      state.settings = { ...state.settings, ...patch }
      return state.settings
    },
    listDevices: async () =>
      state.devices
        .filter((device) => device.revokedAt === null)
        .map(({ id, name, createdAt, lastSeenAt }) => ({
          id,
          name,
          createdAt,
          lastSeenAt,
        })),
    addDevice: async (input: AddRemoteDeviceInput) => {
      const device = {
        id: input.id,
        name: input.name,
        tokenHash: input.tokenHash,
        createdAt: Date.now(),
        lastSeenAt: null,
        revokedAt: null,
      }
      state.devices.push(device)
      return {
        id: device.id,
        name: device.name,
        createdAt: device.createdAt,
        lastSeenAt: device.lastSeenAt,
      }
    },
    findActiveDevice: async (tokenHash) => {
      const device = state.devices.find(
        (d) => d.tokenHash === tokenHash && d.revokedAt === null,
      )
      return device
        ? {
            id: device.id,
            name: device.name,
            createdAt: device.createdAt,
            lastSeenAt: device.lastSeenAt,
          }
        : null
    },
    touchDevice: async (id) => {
      state.touched.push(id)
    },
    revokeDevice: async (id) => {
      const device = state.devices.find((d) => d.id === id)
      if (!device || device.revokedAt !== null) return false
      device.revokedAt = Date.now()
      return true
    },
  }

  return { store, state }
}

function createService(initiallyEnabled = false) {
  const { store, state } = createStore(initiallyEnabled)
  let now = 1_000
  const service = new RemoteService({
    store,
    serverPort: 9215,
    lanAddresses: () => ['192.168.1.5', '10.0.0.8'],
    now: () => now,
  })
  return {
    service,
    state,
    advance: (ms: number) => {
      now += ms
    },
  }
}

describe('RemoteService', () => {
  test('pairing is unavailable until remote access is enabled', async () => {
    const { service } = createService()
    expect(await service.getStatus()).toMatchObject({ enabled: false })
    await expect(service.createPairingCode()).rejects.toThrow('disabled')
  })

  test('pairs once, stores a hash, and authenticates the real token', async () => {
    const { service, state } = createService(true)
    const { code } = await service.createPairingCode()

    const wrongCode = code === '000000' ? '000001' : '000000'
    expect(await service.claimPairing(wrongCode, 'Phone')).toBeNull()
    const paired = await service.claimPairing(code, 'My phone')
    expect(paired?.device.name).toBe('My phone')
    expect(paired?.token).toMatch(/^[0-9a-f]{64}$/)

    // The stored value must be a hash, never the token the phone holds.
    expect(state.devices[0].tokenHash).not.toBe(paired?.token)
    expect(state.devices[0].tokenHash).toMatch(/^[0-9a-f]{64}$/)

    // A code is single-use.
    expect(await service.claimPairing(code, 'Other')).toBeNull()

    const device = await service.authenticate(`Bearer ${paired?.token}`)
    expect(device?.name).toBe('My phone')
    expect(await service.authenticate('Bearer not-a-token')).toBeNull()
    expect(await service.authenticate(undefined)).toBeNull()
  })

  test('codes expire and disabling cuts existing tokens', async () => {
    const { service, advance } = createService(true)
    const { code } = await service.createPairingCode()
    advance(PAIRING_TTL_MS + 1)
    expect(service.currentPairing()).toBeNull()
    expect(await service.claimPairing(code, 'Phone')).toBeNull()

    const fresh = await service.createPairingCode()
    const paired = await service.claimPairing(fresh.code, 'Phone')
    expect(await service.authenticate(`Bearer ${paired?.token}`)).not.toBeNull()

    await service.setEnabled(false)
    expect(await service.authenticate(`Bearer ${paired?.token}`)).toBeNull()
    expect(await service.claimPairing(fresh.code, 'Phone')).toBeNull()
  })

  test('revocation invalidates a token', async () => {
    const { service } = createService(true)
    const { code } = await service.createPairingCode()
    const paired = await service.claimPairing(code, 'Phone')
    if (!paired) throw new Error('pairing failed')

    expect(await service.revoke(paired.device.id)).toBe(true)
    expect(await service.authenticate(`Bearer ${paired.token}`)).toBeNull()
  })

  test('a call checked just before the phone was removed is cut too', async () => {
    const { service } = createService(true)
    const { code } = await service.createPairingCode()
    const paired = await service.claimPairing(code, 'Phone')
    const device = await service.authenticate(`Bearer ${paired?.token}`)
    if (!device) throw new Error('pairing failed')

    await service.revoke(device.id)
    expect(service.revocationSignal(device.id).aborted).toBe(true)
  })

  test('reports one URL per LAN address with a loopback fallback', async () => {
    const { service } = createService(true)
    expect((await service.getStatus()).lanUrls).toEqual([
      'http://192.168.1.5:9215/remote',
      'http://10.0.0.8:9215/remote',
    ])

    const { store } = createStore(true)
    const fallback = new RemoteService({
      store,
      serverPort: 9000,
      lanAddresses: () => [],
    })
    expect((await fallback.getStatus()).lanUrls).toEqual([
      'http://127.0.0.1:9000/remote',
    ])
  })
})

describe('lanAddressesFrom', () => {
  const ipv4 = (address: string, mac: string, internal = false) => [
    {
      address,
      mac,
      internal,
      family: 'IPv4' as const,
      netmask: '255.255.255.0',
      cidr: null,
    },
  ]

  test('lists the real network before virtual adapters', () => {
    // The pairing QR code carries only the first address. Windows can list
    // VPN and virtual machine adapters ahead of Wi-Fi.
    expect(
      lanAddressesFrom({
        Tailscale: ipv4('169.254.83.107', '00:00:00:00:00:00'),
        'ZeroTier One [abc]': ipv4('10.66.0.4', '96:9c:3b:00:00:01'),
        'Ethernet 3': ipv4('192.168.56.1', '0a:00:27:00:00:03'),
        home: ipv4('10.8.0.2', '00:00:00:00:00:00'),
        'vEthernet (WSL)': ipv4('172.26.0.1', '00:15:5d:00:00:01'),
        'Wi-Fi': ipv4('192.168.1.5', '48:45:e6:00:00:01'),
        'Loopback Pseudo-Interface 1': ipv4(
          '127.0.0.1',
          '00:00:00:00:00:00',
          true,
        ),
      }),
    ).toEqual([
      '192.168.1.5',
      '10.66.0.4',
      '192.168.56.1',
      '10.8.0.2',
      '172.26.0.1',
    ])
  })

  test('keeps a real network bridged through a Hyper-V switch first', () => {
    expect(
      lanAddressesFrom({
        'vEthernet (WSL)': ipv4('172.26.0.1', '00:15:5d:00:00:01'),
        'vEthernet (External)': ipv4('192.168.1.5', '48:45:e6:00:00:01'),
      })[0],
    ).toBe('192.168.1.5')
  })
})

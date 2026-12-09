import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { closeDb, initializeDb } from '../../../src/lib/db'
import {
  dbRemoteStore,
  type RemoteStore,
} from '../../../src/lib/remote/remote-store'

describe('remote store', () => {
  const tempDirs: string[] = []

  afterEach(async () => {
    closeDb()
    // Windows keeps WAL files briefly busy after close; cleanup must not turn
    // a passing assertion into a failure.
    await Promise.all(
      tempDirs.map((dir) =>
        rm(dir, { recursive: true, force: true }).catch(() => undefined),
      ),
    )
    tempDirs.length = 0
  })

  function useTempDb(): RemoteStore {
    const dir = mkdtempSync(join(tmpdir(), 'browseros-remote-test-'))
    tempDirs.push(dir)
    initializeDb({ dbPath: join(dir, 'browseros.sqlite') })
    return dbRemoteStore
  }

  test('remote access defaults to off and survives a reopen', async () => {
    const store = useTempDb()
    expect(await store.getSettings()).toEqual({ enabled: false })

    await store.updateSettings({ enabled: true })
    closeDb()
    const dir = tempDirs[tempDirs.length - 1]
    initializeDb({ dbPath: join(dir, 'browseros.sqlite') })
    expect(await dbRemoteStore.getSettings()).toEqual({ enabled: true })
  })

  test('stores only the token hash and finds the active device by it', async () => {
    const store = useTempDb()
    const device = await store.addDevice({
      id: crypto.randomUUID(),
      name: 'Phone',
      tokenHash: 'a'.repeat(64),
    })

    expect(await store.listDevices()).toEqual([device])
    expect(await store.findActiveDevice('a'.repeat(64))).toEqual(device)
    expect(await store.findActiveDevice('b'.repeat(64))).toBeNull()
  })

  test('revoking removes a device from the active list for good', async () => {
    const store = useTempDb()
    const device = await store.addDevice({
      id: crypto.randomUUID(),
      name: 'Phone',
      tokenHash: 'c'.repeat(64),
    })

    expect(await store.revokeDevice(device.id)).toBe(true)
    expect(await store.revokeDevice(device.id)).toBe(false)
    expect(await store.listDevices()).toEqual([])
    expect(await store.findActiveDevice('c'.repeat(64))).toBeNull()
  })
})

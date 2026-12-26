import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { KlavisClient } from '../../../../src/api/services/klavis/client'
import { FileConnectedAppsStore } from '../../../../src/api/services/klavis/connected-apps-store'
import { KlavisService } from '../../../../src/api/services/klavis/service'

let dir: string
let path: string
let services: KlavisService[] = []

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'roo-connected-apps-'))
  path = join(dir, 'klavis-connected-apps.json')
})

afterEach(async () => {
  await Promise.all(services.map((service) => service.stop()))
  services = []
  rmSync(dir, { recursive: true, force: true })
})

const openStore = () => new FileConnectedAppsStore({ dataDir: () => dir })

/** The service of one open Roo; it never reaches Klavis or the relay. */
function openRoo(connected: () => Promise<string[]> = async () => []) {
  const client = {
    submitApiKey: async () => {},
    createStrata: async () => ({ strataId: 'fake', addedServers: [] }),
    deleteServersFromStrata: async () => {},
    getUserIntegrations: async () =>
      (await connected()).map((name) => ({ name, isAuthenticated: true })),
  } as unknown as KlavisClient
  const service = new KlavisService({
    rooId: 'fake',
    client,
    connectedAppsStore: openStore(),
    connect: async () => {
      throw new Error('offline')
    },
    retryDelaysMs: [],
  })
  services.push(service)
  return service
}

const add = (service: KlavisService, serverName: string) =>
  service.submitApiKey({
    serverName,
    apiKeyUrl: 'https://klavis.test',
    apiKey: 'fake',
  })

describe('the list of connected apps', () => {
  it('keeps every app added at the same moment, also by two Roos', async () => {
    const [one, two] = [openRoo(), openRoo()]
    await Promise.all([
      add(one, 'Gmail'),
      add(one, 'Notion'),
      add(two, 'Slack'),
    ])
    expect(await openStore().read()).toEqual(['Gmail', 'Notion', 'Slack'])
  })

  it('keeps an app added while another is removed', async () => {
    const service = openRoo()
    await add(service, 'Gmail')
    await add(service, 'Notion')
    await Promise.all([service.removeConnector('Gmail'), add(service, 'Slack')])
    expect(await openStore().read()).toEqual(['Notion', 'Slack'])
  })

  it('follows Klavis, but not over a change made while it answered', async () => {
    let answer = (_: string[]) => {}
    const service = openRoo(
      () =>
        new Promise((resolve) => {
          answer = resolve
        }),
    )
    for (const name of ['Gmail', 'Notion', 'Slack']) await add(service, name)
    const refresh = async (during: () => Promise<void>, names: string[]) => {
      const refreshed = service.getUserIntegrations()
      await Bun.sleep(30)
      await during()
      answer(names)
      await refreshed
    }
    await refresh(async () => {
      await add(service, 'Linear')
      await service.removeConnector('Gmail')
    }, ['Gmail', 'Notion', 'Slack'])
    expect(await openStore().read()).toEqual(['Linear', 'Notion', 'Slack'])
    // Without a change, an app that is gone there goes here too.
    await refresh(async () => {}, ['Notion'])
    expect(await openStore().read()).toEqual(['Notion'])
  })

  it('is set aside when damaged, and never replaced when unreadable', async () => {
    const damaged = ['', '\0\0\0', '{"servers":["Gma', '{}', 'null']
    for (const text of damaged) {
      writeFileSync(path, text)
      await add(openRoo(), 'Slack')
      expect(await openStore().read()).toEqual(['Slack'])
    }
    const aside = readdirSync(dir).filter((name) => name.includes('.corrupt-'))
    expect(
      aside.map((name) => readFileSync(join(dir, name), 'utf8')).sort(),
    ).toEqual([...damaged].sort())

    rmSync(path)
    mkdirSync(path)
    await expect(openStore().update(() => ['Gmail'])).rejects.toThrow()
  })
})

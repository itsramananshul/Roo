import { afterEach, beforeEach, expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  createProviderModelRoutes,
  type ProviderModelsReportItem,
} from '../../../src/api/routes/provider-models'
import { closeDb, initializeDb } from '../../../src/lib/db'
import { dbProviderStore } from '../../../src/lib/providers/provider-store'

let dir = ''
let server: ReturnType<typeof Bun.serve>
let respond: () => Promise<Response>
let routes: ReturnType<typeof createProviderModelRoutes>

const list = (...ids: string[]) =>
  Response.json({ data: ids.map((id) => ({ id })) })

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'roo-model-status-'))
  initializeDb({ dbPath: join(dir, 'roo.sqlite') })
  respond = async () => list('m-new', 'm-other')
  server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch: () => respond(),
  })
  routes = createProviderModelRoutes()
})
afterEach(() => {
  server.stop(true)
  closeDb()
  rmSync(dir, { recursive: true, force: true })
})

const save = (modelId: string, changes: { baseUrl?: string } = {}) =>
  dbProviderStore.upsert({
    id: 'p1',
    type: 'openai-compatible',
    name: 'Local',
    baseUrl: `http://127.0.0.1:${server.port}/v1`,
    modelId,
    contextWindow: 8000,
    ...changes,
  })
const refresh = () => routes.request('/refresh', { method: 'POST' })
async function status() {
  const body = (await (await routes.request('/status')).json()) as {
    providers: ProviderModelsReportItem[]
  }
  return body.providers.map((item) => [
    item.selectedModelId,
    item.selectedModelListed,
  ])
}

it('checks the model that is saved now, not the one saved at the refresh', async () => {
  await save('m-old')
  await refresh()
  expect(await status()).toEqual([['m-old', false]])

  await save('m-new')
  expect(await status()).toEqual([['m-new', true]])

  await save('m-older')
  expect(await status()).toEqual([['m-older', false]])
})

it('says nothing about a provider that has moved since the refresh', async () => {
  await save('m-old')
  await refresh()
  await save('m-old', { baseUrl: 'http://127.0.0.1:1/v1' })
  expect(await status()).toEqual([])
})

it('keeps the newest list when an earlier refresh ends last', async () => {
  await save('m-new')
  const slow = Promise.withResolvers<Response>()
  const asked = Promise.withResolvers<void>()
  respond = () => {
    asked.resolve()
    return slow.promise
  }
  const first = refresh()
  await asked.promise

  respond = async () => list('m-new')
  await refresh()
  expect(await status()).toEqual([['m-new', true]])

  slow.resolve(list('m-old'))
  await first
  expect(await status()).toEqual([['m-new', true]])
})

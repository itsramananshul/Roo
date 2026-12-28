import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createProvidersRoutes } from '../../../src/api/routes/providers'
import { providerRowToLlmConfig } from '../../../src/api/services/chat-provider-config'
import { closeDb, getDb, initializeDb } from '../../../src/lib/db'
import { providers } from '../../../src/lib/db/schema'
import { dbProviderStore } from '../../../src/lib/providers/provider-store'

const PROVIDER_ID = 'provider-1'

function baseProvider() {
  return {
    id: PROVIDER_ID,
    type: 'openai',
    name: 'My OpenAI',
    modelId: 'gpt-5.5',
    contextWindow: 200000,
    apiKey: 'sk-test',
  }
}

describe('dbProviderStore', () => {
  const tempDirs: string[] = []

  afterEach(async () => {
    closeDb()
    await Promise.all(
      tempDirs.map((dir) => rm(dir, { recursive: true, force: true })),
    )
    tempDirs.length = 0
  })

  function useTempDb() {
    const dir = mkdtempSync(join(tmpdir(), 'roo-providers-test-'))
    tempDirs.push(dir)
    initializeDb({ dbPath: join(dir, 'db', 'roo.sqlite') })
  }

  test('persists header templates across reopen, edits, and explicit removal', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'roo-providers-test-'))
    tempDirs.push(dir)
    const options = { dbPath: join(dir, 'roo.sqlite') }
    initializeDb(options)
    const headers = {
      'x-opencode-session': '{{conversationId}}',
      'x-test': 'value',
    }
    await dbProviderStore.upsert({ ...baseProvider(), headers })
    closeDb()
    initializeDb(options)
    expect((await dbProviderStore.get(PROVIDER_ID))?.headers).toEqual(headers)
    await dbProviderStore.upsert({ ...baseProvider(), name: 'Renamed' })
    expect(
      (await dbProviderStore.getWithCredentials(PROVIDER_ID))?.headers,
    ).toEqual(headers)
    await dbProviderStore.upsert({ ...baseProvider(), headers: {} })
    expect((await dbProviderStore.get(PROVIDER_ID))?.headers).toEqual({})
  })

  // Integer would floor this to 0 and silently make every model deterministic.
  test('temperature survives as a fraction', async () => {
    useTempDb()
    await dbProviderStore.upsert({
      ...baseProvider(),
      temperature: 0.2,
    })

    expect((await dbProviderStore.get(PROVIDER_ID))?.temperature).toBe(0.2)
  })

  test('upsert preserves the creation time it is given', async () => {
    useTempDb()
    await dbProviderStore.upsert({
      ...baseProvider(),
      createdAt: 42,
    })

    expect((await dbProviderStore.get(PROVIDER_ID))?.createdAt).toBe(42)
  })

  // The whole point of merging the tables: one default, of either kind.
  test('the default can be an acp agent, not only an llm provider', async () => {
    useTempDb()
    await dbProviderStore.upsert(baseProvider())
    getDb()
      .insert(providers)
      .values({
        id: 'acp-1',
        kind: 'acp',
        type: 'claude',
        name: 'Claude Code',
        createdAt: 1,
        updatedAt: 1,
      })
      .run()

    expect(await dbProviderStore.setDefault('acp-1')).toBe(true)

    expect(await dbProviderStore.getDefault()).toMatchObject({
      id: 'acp-1',
      kind: 'acp',
    })
  })

  // The app shows the first provider as the default until one is chosen, and
  // again after the chosen one is deleted. Work that names no provider, such as
  // a scheduled task, has to run on that same one.
  test('with nothing selected, requests run on the first LLM provider', async () => {
    useTempDb()
    getDb()
      .insert(providers)
      .values({
        id: 'acp-1',
        kind: 'acp',
        type: 'claude',
        name: 'Claude Code',
        createdAt: 1,
        updatedAt: 1,
      })
      .run()
    expect((await dbProviderStore.getSelectedWithCredentials())?.id).toBe(
      'acp-1',
    )

    await dbProviderStore.upsert(baseProvider())
    expect(await dbProviderStore.getSelectedWithCredentials()).toMatchObject({
      id: PROVIDER_ID,
      apiKey: 'sk-test',
    })

    await dbProviderStore.setDefault('acp-1')
    expect((await dbProviderStore.getSelectedWithCredentials())?.id).toBe(
      'acp-1',
    )
    await dbProviderStore.remove('acp-1')
    expect((await dbProviderStore.getSelectedWithCredentials())?.id).toBe(
      PROVIDER_ID,
    )
  })

  // Settings and new chats take the first of the agents list, the oldest one.
  test('with only agents left, requests run on the one that was added first', async () => {
    useTempDb()
    const row = { kind: 'acp', type: 'claude', name: 'Claude Code' } as const
    getDb()
      .insert(providers)
      .values([
        { ...row, id: 'later', createdAt: 2, updatedAt: 9 },
        { ...row, id: 'first', createdAt: 1, updatedAt: 1 },
      ])
      .run()
    expect((await dbProviderStore.getSelectedWithCredentials())?.id).toBe(
      'first',
    )
  })

  // A partial unique index allows one default row, so moving it has to clear
  // the old one first or the write violates the index.
  test('setting a default clears the previous one', async () => {
    useTempDb()
    await dbProviderStore.upsert(baseProvider())
    await dbProviderStore.upsert({ ...baseProvider(), id: 'provider-2' })

    await dbProviderStore.setDefault(PROVIDER_ID)
    await dbProviderStore.setDefault('provider-2')

    expect((await dbProviderStore.getDefault())?.id).toBe('provider-2')
    expect(
      (await dbProviderStore.list()).filter((row) => row.isDefault),
    ).toHaveLength(1)
  })

  test('an unknown id is refused rather than stored as a stale pointer', async () => {
    useTempDb()
    expect(await dbProviderStore.setDefault('nope')).toBe(false)
    expect(await dbProviderStore.getDefault()).toBeNull()
  })

  test('deleting the default leaves no default behind', async () => {
    useTempDb()
    await dbProviderStore.upsert(baseProvider())
    await dbProviderStore.setDefault(PROVIDER_ID)

    await dbProviderStore.remove(PROVIDER_ID)

    expect(await dbProviderStore.getDefault()).toBeNull()
  })

  // A save must not move the selection as a side effect.
  test('upserting the default provider keeps it default', async () => {
    useTempDb()
    await dbProviderStore.upsert(baseProvider())
    await dbProviderStore.setDefault(PROVIDER_ID)

    await dbProviderStore.upsert({ ...baseProvider(), name: 'Renamed' })

    expect(await dbProviderStore.getDefault()).toMatchObject({
      id: PROVIDER_ID,
      name: 'Renamed',
    })
  })

  test('listLlm excludes acp agents', async () => {
    useTempDb()
    await dbProviderStore.upsert(baseProvider())
    getDb()
      .insert(providers)
      .values({
        id: 'acp-1',
        kind: 'acp',
        type: 'claude',
        name: 'Claude Code',
        createdAt: 1,
        updatedAt: 1,
      })
      .run()

    expect((await dbProviderStore.listLlm()).map((r) => r.id)).toEqual([
      PROVIDER_ID,
    ])
    expect(await dbProviderStore.list()).toHaveLength(2)
  })

  describe('credentials', () => {
    // Every provider read used to hand back the api key and the aws secret,
    // on the list, the get and the default alike.
    test('the ordinary reads return no credentials', async () => {
      useTempDb()
      await dbProviderStore.upsert(baseProvider())
      await dbProviderStore.setDefault(PROVIDER_ID)

      for (const row of [
        await dbProviderStore.get(PROVIDER_ID),
        (await dbProviderStore.list())[0],
        (await dbProviderStore.listLlm())[0],
        await dbProviderStore.getDefault(),
      ]) {
        for (const field of [
          'apiKey',
          'accessKeyId',
          'secretAccessKey',
          'sessionToken',
        ]) {
          expect(row && field in row).toBe(false)
        }
      }
    })

    // The UI still has to show that a key is set, without being given it.
    test('the ordinary reads report whether a credential is set', async () => {
      useTempDb()
      await dbProviderStore.upsert(baseProvider())
      await dbProviderStore.upsert({
        ...baseProvider(),
        id: 'no-key',
        apiKey: undefined,
      })

      expect((await dbProviderStore.get(PROVIDER_ID))?.hasApiKey).toBe(true)
      expect((await dbProviderStore.get('no-key'))?.hasApiKey).toBe(false)
    })

    test('the credentialed read still returns them', async () => {
      useTempDb()
      await dbProviderStore.upsert(baseProvider())

      expect(
        (await dbProviderStore.getWithCredentials(PROVIDER_ID))?.apiKey,
      ).toBe('sk-test')
    })

    // Reads no longer return the key, so an edit cannot send it back. Writing
    // undefined over a working credential on every rename is the failure this
    // prevents.
    test('an absent credential keeps its stored value', async () => {
      useTempDb()
      await dbProviderStore.upsert(baseProvider())

      await dbProviderStore.upsert({
        id: PROVIDER_ID,
        type: 'openai',
        name: 'Renamed',
        modelId: 'gpt-5.5',
        contextWindow: 200000,
      })

      const saved = await dbProviderStore.getWithCredentials(PROVIDER_ID)
      expect(saved?.name).toBe('Renamed')
      expect(saved?.apiKey).toBe('sk-test')
    })

    // A form field the user never filled in submits as an empty string, not
    // as undefined. Treating that as an instruction to clear would wipe the key
    // on exactly the edit this protects.
    test('an empty credential is treated as not supplied', async () => {
      useTempDb()
      await dbProviderStore.upsert(baseProvider())

      await dbProviderStore.upsert({ ...baseProvider(), apiKey: '' })

      expect(
        (await dbProviderStore.getWithCredentials(PROVIDER_ID))?.apiKey,
      ).toBe('sk-test')
    })

    // And an empty value must not read back as a stored credential either.
    // Every flag, not just the api key: they are one definition and a
    // divergence would only show on the credential nobody tested.
    test('an empty credential does not report as set', async () => {
      useTempDb()
      await dbProviderStore.upsert({
        ...baseProvider(),
        apiKey: '',
        accessKeyId: '',
        secretAccessKey: '',
        sessionToken: '',
      })

      const row = await dbProviderStore.get(PROVIDER_ID)
      expect(row?.hasApiKey).toBe(false)
      expect(row?.hasAccessKeyId).toBe(false)
      expect(row?.hasSecretAccessKey).toBe(false)
      expect(row?.hasSessionToken).toBe(false)
    })

    test('every credential survives a blank edit, not just the api key', async () => {
      useTempDb()
      await dbProviderStore.upsert({
        ...baseProvider(),
        accessKeyId: 'AKIA',
        secretAccessKey: 'aws-secret',
        sessionToken: 'token',
      })

      await dbProviderStore.upsert({
        ...baseProvider(),
        apiKey: '',
        accessKeyId: '',
        secretAccessKey: '',
        sessionToken: '',
      })

      expect(
        await dbProviderStore.getWithCredentials(PROVIDER_ID),
      ).toMatchObject({
        apiKey: 'sk-test',
        accessKeyId: 'AKIA',
        secretAccessKey: 'aws-secret',
        sessionToken: 'token',
      })
    })

    test('an explicitly null credential clears it', async () => {
      useTempDb()
      await dbProviderStore.upsert(baseProvider())

      await dbProviderStore.upsert({ ...baseProvider(), apiKey: null })

      expect(
        (await dbProviderStore.getWithCredentials(PROVIDER_ID))?.apiKey,
      ).toBeNull()
      expect((await dbProviderStore.get(PROVIDER_ID))?.hasApiKey).toBe(false)
    })
  })

  test('saving through the route never sends stored credentials back', async () => {
    useTempDb()
    await dbProviderStore.upsert({
      ...baseProvider(),
      apiKey: 'fake-stored-key',
    })
    const response = await createProvidersRoutes().request(
      `/${baseProvider().id}`,
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...baseProvider(),
          name: 'Renamed',
          apiKey: undefined,
        }),
      },
    )
    expect(response.status).toBe(200)
    const text = await response.text()
    expect(text).not.toContain('fake-stored-key')
    expect(JSON.parse(text)).toMatchObject({
      provider: { name: 'Renamed', hasApiKey: true },
    })
  })

  describe('settings an old form saved unasked', () => {
    const routes = createProvidersRoutes()
    const compatible = { ...baseProvider(), type: 'openai-compatible' }

    async function read() {
      const response = await routes.request(`/${PROVIDER_ID}`)
      return (await response.json()).provider
    }
    async function save(settings: Record<string, unknown>) {
      const response = await routes.request(`/${PROVIDER_ID}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...compatible, ...settings }),
      })
      expect(response.status).toBe(200)
      return (await response.json()).provider
    }
    async function sent() {
      const row = await dbProviderStore.getWithCredentials(PROVIDER_ID)
      if (!row) throw new Error('not saved')
      return providerRowToLlmConfig(row)
    }

    test('an old effort is not a choice, and saving the form keeps it so', async () => {
      useTempDb()
      await dbProviderStore.upsert({ ...compatible, reasoningEffort: 'high' })

      const shown = await read()
      expect(shown.reasoningEffort).toBeNull()
      expect((await sent()).reasoningEffort).toBeUndefined()

      await save({ name: 'Renamed', reasoningEffort: shown.reasoningEffort })
      expect((await sent()).reasoningEffort).toBeUndefined()
    })

    test('a chosen effort is sent, and can be taken back', async () => {
      useTempDb()
      await dbProviderStore.upsert({ ...compatible, reasoningEffort: 'high' })

      expect((await save({ reasoningEffort: 'high' })).reasoningEffort).toBe(
        'high',
      )
      expect((await read()).reasoningEffort).toBe('high')
      expect((await sent()).reasoningEffort).toBe('high')

      expect((await save({})).reasoningEffort).toBeNull()
      expect((await sent()).reasoningEffort).toBeUndefined()
    })

    test('an old temperature is not a choice, the same one typed is', async () => {
      useTempDb()
      await dbProviderStore.upsert({ ...compatible, temperature: 0.2 })
      const shown = await read()
      expect(shown.temperature).toBeNull()
      await save({ name: 'Renamed', temperature: shown.temperature })
      expect((await sent()).temperature).toBeUndefined()

      for (const temperature of [0.2, 0, 0.7]) {
        expect((await save({ temperature })).temperature).toBe(temperature)
        expect((await sent()).temperature).toBe(temperature)
      }

      expect((await save({ temperature: null })).temperature).toBeNull()
      expect((await sent()).temperature).toBeUndefined()
    })

    test('one choice does not turn the other old default into one', async () => {
      useTempDb()
      await dbProviderStore.upsert({
        ...compatible,
        temperature: 0.2,
        reasoningEffort: 'high',
      })
      await save({ temperature: 0.2 })
      expect(await sent()).toMatchObject({
        temperature: 0.2,
        reasoningEffort: undefined,
      })
      await save({ reasoningEffort: 'high' })
      expect(await sent()).toMatchObject({
        temperature: undefined,
        reasoningEffort: 'high',
      })
    })
  })
})

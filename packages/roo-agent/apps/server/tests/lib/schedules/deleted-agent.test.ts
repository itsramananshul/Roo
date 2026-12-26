import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdtempSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createScheduledJobRoutes } from '../../../src/api/routes/scheduled-jobs'
import { scheduledAgentRequest } from '../../../src/api/services/chat-provider-config'
import type { RooChatRequest } from '../../../src/api/types'
import { DbAcpAgentStore } from '../../../src/lib/agents/storage/acp-agent-store'
import { closeDb, initializeDb } from '../../../src/lib/db'
import { dbProviderStore } from '../../../src/lib/providers/provider-store'
import { dbScheduledJobStore } from '../../../src/lib/schedules/schedule-store'

let dir: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'roo-deleted-agent-test-'))
  initializeDb({ dbPath: join(dir, 'roo.sqlite') })
})

afterEach(async () => {
  closeDb()
  await rm(dir, { recursive: true, force: true })
})

const task = (id: string, providerId?: string) => ({
  id,
  name: 'Morning digest',
  query: 'summarise my inbox',
  scheduleType: 'daily' as const,
  scheduleTime: '09:00',
  providerId,
})

const addModel = (id: string, name: string) =>
  dbProviderStore.upsert({
    id,
    type: 'openai',
    name,
    modelId: 'a-model',
    contextWindow: 200_000,
  })

const addAgent = (name: string) =>
  new DbAcpAgentStore().create({ name, type: 'claude' })

function save(id: string, body: Record<string, unknown>) {
  return createScheduledJobRoutes().request(`/${id}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
}

describe('a scheduled task whose agent or model was deleted', () => {
  it('is kept and remembers which agent it lost', async () => {
    const agent = await addAgent('My Claude')
    await addModel('other', 'Other')
    await dbScheduledJobStore.upsert(task('own', agent.id))
    await dbScheduledJobStore.upsert(task('default'))

    await new DbAcpAgentStore().delete(agent.id)

    expect(await dbScheduledJobStore.get('own')).toMatchObject({
      enabled: true,
      providerId: null,
      deletedProviderName: 'My Claude',
    })
    // Never named one, so it keeps following the default.
    expect(await dbScheduledJobStore.get('default')).toMatchObject({
      providerId: null,
      deletedProviderName: null,
    })
  })

  it('remembers a deleted model provider the same way', async () => {
    await addModel('gone', 'My OpenAI')
    await dbScheduledJobStore.upsert(task('own', 'gone'))

    expect(await dbProviderStore.remove('gone')).toBe(true)

    expect(await dbScheduledJobStore.get('own')).toMatchObject({
      providerId: null,
      deletedProviderName: 'My OpenAI',
    })
  })

  it('goes on with the next default, and is held once nothing is left', async () => {
    await addModel('first', 'My OpenAI')
    await dbProviderStore.setDefault('first')
    const agent = await addAgent('My Claude')
    await dbScheduledJobStore.upsert(task('own', 'first'))
    await dbScheduledJobStore.upsert(task('default'))
    // What a run of a task without its own agent or model is sent to.
    const nextRun = () =>
      scheduledAgentRequest(
        {
          target: { type: 'browseros' },
          isScheduledTask: true,
        } as RooChatRequest,
        {
          get: dbProviderStore.getWithCredentials,
          getDefault: dbProviderStore.getSelectedWithCredentials,
        },
      )
    expect(await nextRun()).toBeNull()

    await dbProviderStore.remove('first')

    expect(await nextRun()).toMatchObject({
      target: { type: 'claude', agentId: agent.id },
    })
    expect(await dbScheduledJobStore.get('default')).toMatchObject({
      deletedProviderName: null,
    })

    await new DbAcpAgentStore().delete(agent.id)

    expect(await dbScheduledJobStore.get('default')).toMatchObject({
      enabled: true,
      providerId: null,
      deletedProviderName: 'My Claude',
    })
    // Held since before, and still says which one it lost.
    expect(await dbScheduledJobStore.get('own')).toMatchObject({
      deletedProviderName: 'My OpenAI',
    })
  })

  it('stays marked through a pause, and is cleared by a new choice', async () => {
    await addModel('gone', 'My OpenAI')
    await addModel('other', 'Other')
    await dbScheduledJobStore.upsert(task('own', 'gone'))
    await dbProviderStore.remove('gone')

    const paused = await save('own', { ...task('own'), enabled: false })
    expect(await paused.json()).toMatchObject({
      job: { enabled: false, deletedProviderName: 'My OpenAI' },
    })

    const repaired = await save('own', task('own', 'other'))
    expect(await repaired.json()).toMatchObject({
      job: { providerId: 'other', deletedProviderName: null },
    })
  })

  it('cannot be saved with the deleted one, and says why', async () => {
    await addModel('gone', 'My OpenAI')
    await dbScheduledJobStore.upsert(task('own', 'gone'))
    await dbProviderStore.remove('gone')

    const response = await save('own', task('own', 'gone'))

    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({
      error:
        'The agent or model chosen for this task was deleted. Choose another one.',
    })
    expect(await dbScheduledJobStore.get('own')).toMatchObject({
      deletedProviderName: 'My OpenAI',
    })
  })
})

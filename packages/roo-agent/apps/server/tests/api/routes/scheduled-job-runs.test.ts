import { describe, expect, it } from 'bun:test'
import { createScheduledJobRunRoutes } from '../../../src/api/routes/scheduled-job-runs'
import type { ScheduledJobRunRow } from '../../../src/lib/db/schema'
import {
  type ScheduledJobRunStore,
  type ScheduledJobRunUpsert,
  UnknownJobError,
} from '../../../src/lib/schedules/run-store'

const RUN_ID = 'run-1'

function row(overrides: Partial<ScheduledJobRunRow> = {}): ScheduledJobRunRow {
  return {
    id: RUN_ID,
    jobId: 'job-1',
    status: 'completed',
    startedAt: 1000,
    completedAt: 2000,
    result: 'done',
    finalResult: null,
    executionLog: null,
    toolCalls: null,
    error: null,
    attempt: 1,
    diffFromPrevious: null,
    createdAt: 1,
    updatedAt: 2,
    ...overrides,
  }
}

function memoryStore(initial: ScheduledJobRunRow[] = []) {
  const rows = new Map(initial.map((r) => [r.id, r]))
  const store: ScheduledJobRunStore = {
    list: async () => [...rows.values()],
    get: async (id) => rows.get(id) ?? null,
    upsert: async (input: ScheduledJobRunUpsert) => {
      const existing = rows.get(input.id)
      const saved = {
        ...row(),
        ...input,
        createdAt: existing?.createdAt ?? input.createdAt ?? 100,
        updatedAt: 200,
      } as ScheduledJobRunRow
      rows.set(saved.id, saved)
      return saved
    },
    remove: async (id) => rows.delete(id),
    prune: async (jobId, keep = 15) => {
      const ofJob = [...rows.values()]
        .filter((r) => r.jobId === jobId)
        .sort((a, b) => b.startedAt - a.startedAt)
      const stale = ofJob.slice(keep)
      for (const run of stale) rows.delete(run.id)
      return stale.length
    },
    previousCompleted: async (jobId, startedAt, excludeId) =>
      [...rows.values()]
        .filter(
          (r) =>
            r.jobId === jobId &&
            r.status === 'completed' &&
            r.startedAt < startedAt &&
            r.id !== excludeId,
        )
        .sort((a, b) => b.startedAt - a.startedAt)[0] ?? null,
  }
  return { store, rows }
}

const body = {
  jobId: 'job-1',
  status: 'running' as const,
  startedAt: 1000,
}

function put(
  routes: ReturnType<typeof createScheduledJobRunRoutes>,
  payload: unknown,
  runId = RUN_ID,
) {
  return routes.request(`/${runId}`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  })
}

describe('scheduled job run routes', () => {
  it('lists runs', async () => {
    const routes = createScheduledJobRunRoutes(memoryStore([row()]))
    const response = await routes.request('/')

    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ runs: [{ id: RUN_ID }] })
  })

  it('names the runs some open profile is doing', async () => {
    const live = ['ends-meanwhile']
    const { store } = memoryStore([row()])
    const routes = createScheduledJobRunRoutes({
      store: {
        ...store,
        list: async () => {
          live.splice(0, 1, 'starts-meanwhile')
          return store.list()
        },
      },
      claims: {
        liveRunIds: () => [...live],
        stoppedRunIds: () => ['run-9'],
        stopRun: async () => true,
      },
    })
    expect(await (await routes.request('/')).json()).toMatchObject({
      liveRunIds: ['ends-meanwhile', 'starts-meanwhile'],
    })
  })

  it('stops a run for the app, but not for a web page', async () => {
    const stopped: string[] = []
    const routes = createScheduledJobRunRoutes({
      store: memoryStore().store,
      claims: {
        liveRunIds: () => [],
        stoppedRunIds: () => [],
        stopRun: async (runId) => {
          stopped.push(runId)
          return true
        },
      },
    })
    const stop = (origin: string) =>
      routes.request(
        `/${RUN_ID}/stop`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Host: 'localhost',
            Origin: origin,
          },
          body: '{}',
        },
        { server: { requestIP: () => ({ address: '127.0.0.1' }) } },
      )
    expect((await stop('https://example.com')).status).toBe(403)
    expect(stopped).toEqual([])
    const response = await stop('chrome-extension://roo')
    expect(await response.json()).toEqual({ stopped: true })
    expect(stopped).toEqual([RUN_ID])
  })

  it('clears "Interrupted" from a run that finished after all', async () => {
    const { store, rows } = memoryStore([
      row({ status: 'failed', error: 'Interrupted' }),
    ])
    await put(createScheduledJobRunRoutes({ store }), {
      ...body,
      status: 'completed',
    })
    expect(rows.get(RUN_ID)).toMatchObject({ status: 'completed', error: null })
  })

  it('keeps a finished result when an older report comes late', async () => {
    const { store, rows } = memoryStore([row({ result: 'the answer' })])
    const response = await put(createScheduledJobRunRoutes({ store }), {
      ...body,
      status: 'failed',
      completedAt: 1500,
      error: 'Failed to fetch',
    })
    expect(await response.json()).toMatchObject({
      run: { status: 'completed' },
    })
    expect(rows.get(RUN_ID)?.result).toBe('the answer')
  })

  it('takes a run only from the profile that has it, until it is done', async () => {
    const { store, rows } = memoryStore([row({ status: 'running' })])
    const claims = {
      liveRunIds: () => [RUN_ID],
      isHeldByAnother: (_id: string, profile: string) => profile !== 'b',
    }
    const routes = createScheduledJobRunRoutes({ store, claims })
    const failed = { ...body, status: 'failed', completedAt: 9000 }
    await put(routes, { ...failed, profileId: 'a' })
    expect(rows.get(RUN_ID)?.status).toBe('running')
    await put(routes, { ...failed, profileId: 'b' })
    expect(rows.get(RUN_ID)?.status).toBe('failed')
    await put(routes, { ...body, status: 'completed', profileId: 'a' })
    expect(rows.get(RUN_ID)?.status).toBe('completed')
  })

  it('tells a deleted task from a write that went wrong', async () => {
    const { store } = memoryStore()
    const answerTo = async (error: Error) => {
      const upsert = async () => {
        throw error
      }
      const routes = createScheduledJobRunRoutes({
        store: { ...store, upsert },
      })
      return (await put(routes, body)).status
    }
    expect(await answerTo(new UnknownJobError())).toBe(404)
    expect(await answerTo(new Error('disk full'))).toBe(500)
  })

  it('writes a run', async () => {
    const { store, rows } = memoryStore()
    const response = await put(createScheduledJobRunRoutes({ store }), body)

    expect(response.status).toBe(200)
    expect(rows.get(RUN_ID)).toMatchObject({ status: 'running' })
  })

  it('keeps the tool call log across a write', async () => {
    const { store, rows } = memoryStore()
    const toolCalls = [
      {
        id: 'call-1',
        name: 'browser_navigate',
        input: { url: 'https://example.com' },
        timestamp: '2026-01-02T03:04:05.000Z',
      },
    ]

    await put(createScheduledJobRunRoutes({ store }), { ...body, toolCalls })

    expect(rows.get(RUN_ID)?.toolCalls).toEqual(toolCalls)
  })

  // The cap moved here from the extension, so a write has to apply it or the
  // history grows without bound now that nothing else trims it.
  it('trims a job past the run cap on write', async () => {
    const existing = Array.from({ length: 15 }, (_, i) =>
      row({ id: `run-${i}`, startedAt: 1000 + i }),
    )
    const { store, rows } = memoryStore(existing)

    await put(
      createScheduledJobRunRoutes({ store }),
      { ...body, startedAt: 9999 },
      'run-new',
    )

    expect(rows.size).toBe(15)
    expect(rows.has('run-0')).toBe(false)
    expect(rows.has('run-new')).toBe(true)
  })

  it('rejects a status the schema does not know', async () => {
    const routes = createScheduledJobRunRoutes(memoryStore())
    const response = await put(routes, { ...body, status: 'cancelled' })

    expect(response.status).toBe(400)
  })

  it('returns 404 for an unknown run', async () => {
    const routes = createScheduledJobRunRoutes(memoryStore())
    expect((await routes.request(`/${RUN_ID}`)).status).toBe(404)
  })

  it('deletes a run', async () => {
    const { store, rows } = memoryStore([row()])
    const routes = createScheduledJobRunRoutes({ store })

    expect(
      (await routes.request(`/${RUN_ID}`, { method: 'DELETE' })).status,
    ).toBe(200)
    expect(rows.size).toBe(0)
  })

  it('diffs a completed run against the previous completed run', async () => {
    const { store, rows } = memoryStore([
      row({ id: 'older', startedAt: 100, result: 'Price: $8' }),
      row({ id: 'prev', startedAt: 500, result: 'Headline\nPrice: $10' }),
      row({ id: 'failed', status: 'failed', startedAt: 700, result: 'boom' }),
    ])
    const routes = createScheduledJobRunRoutes({ store })

    await put(routes, body, 'run-new')
    expect(rows.get('run-new')?.diffFromPrevious ?? null).toBeNull()

    await put(
      routes,
      {
        ...body,
        startedAt: 1000,
        status: 'completed',
        result: 'Headline\nPrice: $12',
        attempt: 2,
      },
      'run-new',
    )
    const saved = rows.get('run-new')
    expect(saved?.attempt).toBe(2)
    expect(saved?.diffFromPrevious).toContain('-Price: $10')
    expect(saved?.diffFromPrevious).toContain('+Price: $12')
  })

  it('stores an empty diff when nothing changed and null with no baseline', async () => {
    const { store, rows } = memoryStore([
      row({ id: 'prev', startedAt: 500, result: 'same' }),
    ])
    const routes = createScheduledJobRunRoutes({ store })
    await put(
      routes,
      { ...body, startedAt: 1000, status: 'completed', result: 'same' },
      'run-new',
    )
    expect(rows.get('run-new')?.diffFromPrevious).toBe('')

    await put(
      routes,
      { ...body, startedAt: 10, status: 'completed', result: 'first' },
      'run-first',
    )
    expect(rows.get('run-first')?.diffFromPrevious).toBeNull()
  })

  it('rejects an attempt below 1', async () => {
    const routes = createScheduledJobRunRoutes(memoryStore())
    expect((await put(routes, { ...body, attempt: 0 })).status).toBe(400)
  })
})

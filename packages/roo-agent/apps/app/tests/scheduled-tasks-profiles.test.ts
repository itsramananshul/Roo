import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  setDefaultTimeout,
} from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

/**
 * Several open browser profiles share one server and its scheduled tasks.
 * Each profile here is a process of its own running the real background code
 * against the real server routes; killing it is closing the profile.
 */

const SERVER = resolve(
  import.meta.dir,
  '../../server/tests/__fixtures__/scheduled-runs-server.ts',
)
const PROFILE = resolve(import.meta.dir, 'profile-process.ts')
const APP_DIR = resolve(import.meta.dir, '..')
const JOB_ID = 'job-1'

interface Run {
  id: string
  status: string
  attempt: number
  result: string | null
  error: string | null
  completedAt: number | null
  notices: string[] | null
}

type Child = ReturnType<typeof Bun.spawn>

let dir: string
let port: number
let children: Child[] = []

function start(args: string[], onMessage: (message: never) => void): Child {
  const child = Bun.spawn([process.execPath, ...args], {
    cwd: APP_DIR,
    ipc: onMessage as (message: unknown) => void,
    stdout: 'ignore',
    stderr: 'ignore',
  })
  children.push(child)
  return child
}

class Profile {
  private nextId = 0
  private readonly replies = new Map<number, (result: never) => void>()

  private constructor(private readonly name: string) {}

  private child!: Child

  static async open(name: string, apps: string[] = []): Promise<Profile> {
    if (apps.length > 0) {
      const mcpServers = apps.map((app) => ({
        id: app,
        displayName: app,
        type: 'managed',
        managedServerName: app,
      }))
      writeFileSync(
        join(dir, `${name}.json`),
        JSON.stringify({ storage: { mcpServers }, alarms: {} }),
      )
    }
    const profile = new Profile(name)
    await profile.reopen()
    return profile
  }

  async reopen(): Promise<void> {
    const before = await connections()
    const ready = Promise.withResolvers<void>()
    this.child = start(
      [PROFILE, String(port), join(dir, `${this.name}.json`)],
      (message: { ready?: true; id?: number; result?: never }) => {
        if (message.ready) ready.resolve()
        else this.replies.get(message.id ?? -1)?.(message.result as never)
      },
    )
    await ready.promise
    await until(async () => (await connections()) > before)
  }

  private ask<T>(op: string, name?: string): Promise<T> {
    const id = this.nextId++
    const reply = Promise.withResolvers<T>()
    this.replies.set(id, reply.resolve as (result: never) => void)
    this.child.send({ id, op, name })
    return reply.promise
  }

  fire = (name: string) => this.ask<null>('fire', name)
  fireDue = (jobId = JOB_ID) => this.fire(`scheduled-job-${jobId}`)
  startup = () => this.ask<null>('startup')
  pause = () => this.ask<null>('pause', JOB_ID)
  resume = () => this.ask<null>('resume', JOB_ID)
  alarms = () => this.ask<string[]>('alarms')
  notifications = () => this.ask<string[]>('notifications')
  /** Moves whenever the profile's open pages load the runs again. */
  revision = (): number =>
    JSON.parse(readFileSync(join(dir, `${this.name}.json`), 'utf8')).storage[
      'schedule-revision'
    ] ?? 0
  profileId = () => this.ask<string>('profileId')
  fly = (zone: string) => this.ask<null>('zone', zone)
  advance = (minutes: number) => this.ask<null>('advance', String(minutes))
  /** Refuses the profile's new requests; it still counts as open. */
  offline = (on: boolean) => this.ask<null>('offline', on ? 'yes' : 'no')
  breakChats = () => this.ask<null>('breakChats')
  /** Cut off from the server, which takes the profile for closed. */
  cutOff = async () => {
    await this.offline(true)
    await this.breakChats()
    await this.ask<null>('breakPanels')
  }
  /** Answers when the run ends, or at once when it was not started. */
  runNow = () =>
    this.ask<{ success: boolean; error?: string }>('runNow', JOB_ID)
  stop = (runId: string) => this.ask<{ success: boolean }>('stop', runId)

  /** The pending alarm of that kind, fired as soon as it is there. */
  async fireNext(kind: 'watch' | 'retry' | 'report'): Promise<void> {
    const prefix = `scheduled-${kind}`
    const pending = await until(async () =>
      (await this.alarms()).find((name) => name.startsWith(prefix)),
    )
    await this.fire(pending)
  }

  /** The whole profile goes away at once, as in a crash or a closed window. */
  async close(): Promise<void> {
    this.child.kill('SIGKILL')
    await this.child.exited
  }
}

async function until<T>(
  read: () => Promise<T | undefined | null | false>,
): Promise<T> {
  const deadline = Date.now() + 10_000
  while (Date.now() < deadline) {
    const value = await read()
    if (value) return value
    await Bun.sleep(20)
  }
  throw new Error('Timed out')
}

async function call<T>(path: string, method = 'GET', body?: unknown) {
  const response = await fetch(`http://127.0.0.1:${port}${path}`, {
    method,
    ...(body !== undefined && {
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
  })
  return (await response.json()) as T
}

const saveJob = (job: Record<string, unknown> = {}, id = JOB_ID) =>
  call(`/scheduled-jobs/${id}`, 'PUT', {
    name: 'Report',
    query: 'send the report',
    scheduleType: 'daily',
    scheduleTime: '00:00',
    ...job,
  })

const connections = () => call<number>('/test/connections')
const chats = () =>
  call<Array<{ conversationId: string; apps: string[]; accessMode?: string }>>(
    '/test/chats',
  )
const runs = async () =>
  (await call<{ runs: Run[] }>('/scheduled-job-runs')).runs
const statuses = async () => (await runs()).map((run) => run.status).sort()
const chatCount = (count: number) =>
  until(async () => (await chats()).length === count)
const endChat = async (index: number, error?: string) =>
  call('/test/end', 'POST', {
    conversationId: (await chats())[index]?.conversationId,
    error,
  })
/** Roo has something to say about a download of that chat's agent. */
const tell = async (index: number, markdown: string) =>
  call('/test/notice', 'POST', {
    conversationId: (await chats())[index]?.conversationId,
    markdown,
  })
/** Lets time pass for the server and the open profiles. */
const advance = async (minutes: number, ...profiles: Profile[]) => {
  await call('/test/advance', 'POST', { minutes })
  for (const profile of profiles) await profile.advance(minutes)
}
/** Long enough for a run that should not start to show up. */
const settle = () => Bun.sleep(300)
const runsBecome = (...expected: string[]) =>
  until(async () => (await statuses()).join() === expected.join())

setDefaultTimeout(60_000)

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'roo-profiles-'))
  port = await new Promise<number>((done) =>
    start([SERVER, join(dir, 'roo.sqlite')], (message: { port: number }) =>
      done(message.port),
    ),
  )
})

afterEach(async () => {
  for (const child of children) child.kill('SIGKILL')
  await Promise.all(children.map((child) => child.exited))
  children = []
  rmSync(dir, { recursive: true, force: true })
})

describe('a scheduled task with two browser profiles open', () => {
  it('runs once', async () => {
    await saveJob()
    const [a, b] = [await Profile.open('a'), await Profile.open('b')]
    await a.fireDue()
    await chatCount(1)
    await b.fireDue()
    await Bun.sleep(200)
    expect(await chats()).toHaveLength(1)
    await b.fireNext('watch')
    await until(async () => (await b.alarms()).join().includes('watch'))
    await endChat(0)
    await runsBecome('completed')
    // Told that it is done, the other profile stops asking.
    await b.fireNext('watch')
    await Bun.sleep(200)
    expect((await b.alarms()).join()).not.toContain('watch')
    expect(await chats()).toHaveLength(1)
  })

  it('is finished by the other profile when the first one closes', async () => {
    await saveJob()
    const [a, b] = [await Profile.open('a'), await Profile.open('b')]
    await a.fireDue()
    await chatCount(1)
    await b.fireDue()
    await a.close()
    await until(async () => (await runs())[0]?.error?.startsWith('Interrupted'))

    await b.fireNext('watch')
    await runsBecome('running')
    await endChat(0)
    await runsBecome('completed')
    // The agent was still at work on the server, so nothing was done twice.
    expect(await chats()).toHaveLength(1)
    expect((await runs())[0]).toMatchObject({
      result: 'the report',
      error: null,
    })
  })

  it('is taken over after the other profile restarted too', async () => {
    await saveJob()
    const [a, b] = [await Profile.open('a'), await Profile.open('b')]
    await a.fireDue()
    await chatCount(1)
    await b.fireDue()
    await until(async () => (await b.alarms()).join().includes('watch'))
    await a.close()
    await b.close()
    await b.reopen()
    await b.startup()
    await until(async () => (await runs())[0]?.status === 'failed')
    await b.fireNext('watch')
    await endChat(0)
    await runsBecome('completed')
  })

  it('leaves a retry to its profile, or to the other when it closed', async () => {
    await saveJob()
    const [a, b] = [await Profile.open('a'), await Profile.open('b')]
    await a.fireDue()
    await chatCount(1)
    await b.fireDue()
    await endChat(0, 'model unavailable')
    await until(async () => (await a.alarms()).join().includes('retry'))
    await b.fireNext('watch')
    await until(async () => (await b.alarms()).join().includes('watch'))
    expect(await chats()).toHaveLength(1)

    await a.close()
    await call('/test/advance', 'POST', { minutes: 2 })
    await b.fireNext('watch')
    await chatCount(2)
    await endChat(1)
    await runsBecome('completed', 'failed')
    expect((await runs()).find((run) => run.attempt === 2)?.status).toBe(
      'completed',
    )
  })

  it('gives up once, after the last retry', async () => {
    await saveJob({ maxRetries: 1 })
    const [a, b] = [await Profile.open('a'), await Profile.open('b')]
    await a.fireDue()
    await chatCount(1)
    await b.fireDue()
    await endChat(0, 'model unavailable')
    await a.fireNext('retry')
    await chatCount(2)
    await endChat(1, 'model unavailable')
    await until(async () => (await a.notifications()).length === 1)
    await b.fireNext('watch')
    await Bun.sleep(200)
    expect(await chats()).toHaveLength(2)
    expect(await b.notifications()).toEqual([])
  })

  it('runs in the profile it was made in, with the apps of that profile', async () => {
    const a = await Profile.open('a', ['gmail'])
    const b = await Profile.open('b')
    await saveJob({ homeProfileId: await a.profileId() })
    await b.fireDue()
    await until(async () => (await b.alarms()).join().includes('watch'))
    expect(await chats()).toHaveLength(0)
    await a.fireDue()
    await chatCount(1)
    await b.fireNext('watch')
    await Bun.sleep(200)
    expect((await chats()).map((chat) => chat.apps)).toEqual([['gmail']])
  })

  it('waits for that profile through the interval of an hourly task', async () => {
    const a = await Profile.open('a', ['gmail'])
    const b = await Profile.open('b')
    await saveJob({
      scheduleType: 'hourly',
      scheduleInterval: 1,
      homeProfileId: await a.profileId(),
    })
    // Interval alarms go off at a different minute in each profile.
    await b.fireDue()
    await b.fireNext('watch')
    await until(async () => (await b.alarms()).join().includes('watch'))
    expect(await chats()).toHaveLength(0)
    await a.fireDue()
    await chatCount(1)
    expect((await chats())[0]?.apps).toEqual(['gmail'])
  })

  it('runs on time in the profile it was resumed in', async () => {
    const [a, b] = [await Profile.open('a'), await Profile.open('b')]
    await saveJob({
      scheduleType: 'hourly',
      scheduleInterval: 24,
      homeProfileId: await a.profileId(),
    })
    // Only the profile it is resumed in has an alarm for it afterwards.
    await a.pause()
    await b.resume()
    expect((await a.alarms()).join()).not.toContain(JOB_ID)
    expect(await b.alarms()).toContain(`scheduled-job-${JOB_ID}`)
    await advance(24 * 60, a, b)
    await b.fireDue()
    await chatCount(1)
  })

  // Resuming starts the wait again, but only in the profile it is done in: the
  // others keep the alarm they had.
  for (const schedule of [
    { scheduleType: 'hourly', scheduleInterval: 24 },
    { scheduleType: 'daily', scheduleTime: '00:00' },
  ]) {
    it(`does not run early elsewhere after a resume (${schedule.scheduleType})`, async () => {
      const a = await Profile.open('a', ['gmail'])
      const b = await Profile.open('b')
      await saveJob({
        ...schedule,
        homeProfileId: await a.profileId(),
        // Half a minute is left of the interval it was made with, so nobody
        // waits for the other profile any more.
        createdAt: Date.now() - (24 * 60 - 0.5) * 60_000,
      })
      await a.pause()
      await a.resume()
      await b.fireDue()
      await settle()
      const watch = (await b.alarms()).find((name) => name.includes('watch'))
      if (watch) await b.fire(watch)
      await settle()
      expect(await chats()).toEqual([])

      await advance(24 * 60, a, b)
      await b.fireDue()
      await until(async () => (await b.alarms()).join().includes('watch'))
      expect(await chats()).toEqual([])
      await a.fireDue()
      await chatCount(1)
      expect((await chats())[0]?.apps).toEqual(['gmail'])
    })
  }

  it('runs elsewhere when the profile it was made in is closed or silent', async () => {
    const a = await Profile.open('a', ['gmail'])
    const b = await Profile.open('b')
    await saveJob({ homeProfileId: await a.profileId() })
    await b.fireDue()
    await b.fireNext('watch')
    await chatCount(1)

    await saveJob({ homeProfileId: await a.profileId() }, 'job-2')
    await a.close()
    await b.fireDue('job-2')
    await chatCount(2)
  })

  it('gives an older task to the profile that has connected apps', async () => {
    await saveJob()
    const b = await Profile.open('b')
    const a = await Profile.open('a', ['gmail'])
    await b.fireDue()
    await until(async () => (await b.alarms()).join().includes('watch'))
    await a.fireDue()
    await chatCount(1)
    expect((await chats())[0]?.apps).toEqual(['gmail'])
  })
})

describe('a journey with two browser profiles open', () => {
  /** Both have an alarm for 14:00 in New York, where it is that time. */
  async function inNewYork(localTime: string): Promise<[Profile, Profile]> {
    const [a, b] = [await Profile.open('a'), await Profile.open('b')]
    const minutes = (Date.parse(`${localTime}-04:00`) - Date.now()) / 60_000
    await advance(minutes, a, b)
    const setUp = Date.now() + (minutes - 24 * 60) * 60_000
    await saveJob({
      scheduleTime: '14:00',
      homeProfileId: await a.profileId(),
      homeSince: setUp,
      createdAt: setUp,
    })
    for (const each of [a, b]) {
      await each.fly('America/New_York')
      await each.startup()
      await until(async () => (await each.alarms()).length > 0)
    }
    return [a, b]
  }

  it('runs once on a day that has its time twice', async () => {
    const [a, b] = await inNewYork('2030-06-10T13:59:59')
    await advance(1, a, b)
    await a.fireDue()
    await chatCount(1)
    await b.fireDue()
    await endChat(0)
    await runsBecome('completed')
    await a.fly('America/Los_Angeles')
    await b.fly('America/Los_Angeles')
    await settle()
    await advance(180, a, b)
    // The one it was not made in asks first.
    await b.fireDue()
    await settle()
    await a.fireDue()
    await settle()
    expect(await chats()).toHaveLength(1)
    await advance(24 * 60, a, b)
    await a.fireDue()
    await chatCount(2)
  })

  it('says once that a day was jumped over', async () => {
    const [a, b] = await inNewYork('2030-06-10T13:00:00')
    await b.fly('Asia/Tokyo')
    await a.fly('Asia/Tokyo')
    await runsBecome('failed')
    await settle()
    expect((await runs()).map((run) => run.error)).toEqual([
      expect.stringContaining('Did not run on June 10'),
    ])
    const shown = await Promise.all([a.notifications(), b.notifications()])
    expect(shown.flat()).toHaveLength(1)
    // 02:00 there: twelve hours to go.
    await advance(12 * 60, a, b)
    await b.fireDue()
    await a.fireDue()
    await chatCount(1)
    await settle()
    expect(await chats()).toHaveLength(1)
  })
})

describe('several missed tasks of one profile', () => {
  /** `a` catches up on two tasks made in it; `b` is refused the second once. */
  async function catchUp(): Promise<{ a: Profile; b: Profile }> {
    const a = await Profile.open('a', ['gmail'])
    const b = await Profile.open('b')
    const homeProfileId = await a.profileId()
    await saveJob({ homeProfileId }, 'job-1')
    await saveJob({ homeProfileId }, 'job-2')
    await call('/test/backdate', 'POST')
    await a.startup()
    await chatCount(1)
    await b.fireDue('job-2')
    await until(async () => (await b.alarms()).join().includes('watch'))
    return { a, b }
  }
  const apps = async () => (await chats()).map((chat) => chat.apps)

  it('all run there, however long the first one takes', async () => {
    const { b } = await catchUp()
    await b.fireNext('watch')
    await until(async () => (await b.alarms()).join().includes('watch'))
    expect(await apps()).toEqual([['gmail']])

    await endChat(0)
    await chatCount(2)
    await endChat(1)
    await runsBecome('completed', 'completed')
    expect(await apps()).toEqual([['gmail'], ['gmail']])
    await b.fireNext('watch')
    await Bun.sleep(200)
    expect((await b.alarms()).join()).not.toContain('watch')
    expect(await chats()).toHaveLength(2)
  })

  it('go on after one of them was deleted meanwhile', async () => {
    const a = await Profile.open('a', ['gmail'])
    for (const id of ['job-1', 'job-2', 'job-3']) await saveJob({}, id)
    await call('/test/backdate', 'POST')
    await a.startup()
    await chatCount(1)
    await call('/scheduled-jobs/job-2', 'DELETE')
    await endChat(0)
    await chatCount(2)
  })

  it('are done by another one when that profile closes', async () => {
    const { a, b } = await catchUp()
    await a.close()
    await until(async () => (await statuses()).join() === 'failed')
    await b.fireNext('watch')
    await chatCount(2)
    expect(await apps()).toEqual([['gmail'], []])
  })
})

describe('a run whose browser profile is gone', () => {
  it('stops showing as running, and a live one keeps going', async () => {
    await saveJob({}, 'job-1')
    await saveJob({}, 'job-2')
    await saveJob({}, 'job-3')
    const [a, b] = [await Profile.open('a'), await Profile.open('b')]
    // Two at the same minute in one profile, and one in the other.
    await Promise.all([a.fireDue('job-1'), a.fireDue('job-2')])
    await b.fireDue('job-3')
    await chatCount(3)
    await runsBecome('running', 'running', 'running')
    // Another profile starting must not touch them.
    const c = await Profile.open('c')
    await c.startup()
    await Bun.sleep(300)
    expect(await statuses()).toEqual(['running', 'running', 'running'])

    await a.close()
    await runsBecome('failed', 'failed', 'running')
  })
})

describe('a scheduled run that asks the user something', () => {
  const questions = async () =>
    (
      await call<{ requests: Array<{ scheduledRunId?: string }> }>(
        '/ask-user/pending',
      )
    ).requests

  async function waitingRun() {
    await saveJob()
    const profile = await Profile.open('a')
    await profile.fireDue()
    await chatCount(1)
    await runsBecome('running')
    const conversationId = (await chats())[0]?.conversationId ?? ''
    await call('/test/ask', 'POST', {
      conversationId,
      question: 'Which account?',
    })
    return { profile, conversationId, runId: (await runs())[0]?.id ?? '' }
  }

  const expectStopped = async (profile: Profile) => {
    await runsBecome('failed')
    expect((await runs())[0]?.error).toBe('Cancelled by user')
    expect(await questions()).toEqual([])
    await settle()
    expect((await profile.alarms()).join()).not.toContain('retry')
    expect(await profile.notifications()).toEqual([])
  }

  it('is named with its question, so its result can show it', async () => {
    const { runId } = await waitingRun()
    expect(await questions()).toMatchObject([{ scheduledRunId: runId }])
  })

  it('takes the question back when it is cancelled', async () => {
    const { profile, runId } = await waitingRun()
    expect(await profile.stop(runId)).toEqual({ success: true })
    await expectStopped(profile)
  })

  it('is not tried again when it is stopped in the side panel', async () => {
    const { profile, conversationId } = await waitingRun()
    await fetch(`http://127.0.0.1:${port}/chat/${conversationId}/stop`, {
      method: 'POST',
      headers: { Origin: 'chrome-extension://roo' },
    })
    await expectStopped(profile)
  })

  it('is not done again when it is stopped after its profile closed', async () => {
    const { profile, conversationId } = await waitingRun()
    const other = await Profile.open('b')
    await other.fireDue()
    await profile.close()
    await fetch(`http://127.0.0.1:${port}/chat/${conversationId}/stop`, {
      method: 'POST',
      headers: { Origin: 'chrome-extension://roo' },
    })
    await runsBecome('failed')
    expect(await questions()).toEqual([])
    await other.fireNext('watch')
    await settle()
    expect(await chats()).toHaveLength(1)
    expect(await statuses()).toEqual(['failed'])
    expect(await other.notifications()).toEqual([])
  })

  it('says that nobody answered, once, and leaves the task free', async () => {
    const { profile, conversationId } = await waitingRun()
    await call('/test/nobody-answers', 'POST', { conversationId })
    await runsBecome('failed')
    expect((await runs())[0]?.result).toStartWith('Nobody answered')
    expect(await questions()).toEqual([])
    await until(async () => (await profile.notifications()).length === 1)
    expect((await profile.alarms()).join()).not.toContain('retry')
  })
})

describe('a run that comes due while the last one is still going', () => {
  const hourly = { scheduleType: 'hourly', scheduleInterval: 1 }

  it('is skipped in every profile and not made up for', async () => {
    await saveJob(hourly)
    await saveJob(hourly, 'job-2')
    const [a, b] = [await Profile.open('a'), await Profile.open('b')]
    // Nothing ends this chat yet: it works, or waits for the user's answer.
    await a.fireDue()
    await chatCount(1)
    await advance(60, a, b)
    await a.fireDue()
    await b.fireDue()
    await settle()
    expect(await statuses()).toEqual(['running'])
    // Another task is not held up.
    await b.fireDue('job-2')
    await chatCount(2)

    await endChat(0)
    await runsBecome('completed', 'running')
    // Alarms of one interval go off at another minute in another profile.
    await b.fireDue()
    await a.startup()
    await b.startup()
    await settle()
    expect(await chats()).toHaveLength(2)
    expect((await a.alarms()).join()).not.toMatch(/watch|retry/)
    expect((await b.alarms()).join()).not.toMatch(/watch|retry/)
    expect(await a.notifications()).toEqual([])

    await advance(60, a, b)
    await a.fireDue()
    await chatCount(3)
  })

  it('is not made up for after Roo was closed either', async () => {
    await saveJob()
    const a = await Profile.open('a')
    await a.fireDue()
    await chatCount(1)
    await advance(24 * 60 + 1, a)
    await a.fireDue()
    await settle()
    expect(await chats()).toHaveLength(1)
    await a.close()
    await runsBecome('failed')
    await a.reopen()
    await a.advance(24 * 60 + 1)
    await a.startup()
    await settle()
    expect(await chats()).toHaveLength(1)
  })

  it('does not start beside it by hand', async () => {
    await saveJob(hourly)
    const [a, b] = [await Profile.open('a'), await Profile.open('b')]
    const first = a.runNow()
    await chatCount(1)
    for (const profile of [a, b]) {
      // An answer has to come now, not when the first run ends.
      const answer = await Promise.race([profile.runNow(), Bun.sleep(2_000)])
      expect(answer).toEqual({
        success: false,
        error: 'This task is already running',
      })
    }
    await a.fireDue()
    await settle()
    expect(await chats()).toHaveLength(1)
    await endChat(0)
    expect(await first).toMatchObject({ success: true })
    void b.runNow()
    await chatCount(2)
  })

  it('runs again after Stop', async () => {
    await saveJob(hourly)
    const a = await Profile.open('a')
    await a.fireDue()
    await runsBecome('running')
    await chatCount(1)
    await a.stop((await runs())[0]?.id ?? '')
    await runsBecome('failed')
    await advance(60, a)
    await a.fireDue()
    await chatCount(2)
  })

  it('carries on with a run whose profile closed while the agent works', async () => {
    await saveJob(hourly)
    const a = await Profile.open('a')
    await a.fireDue()
    await chatCount(1)
    await a.close()
    await runsBecome('failed')
    await a.reopen()
    await advance(60, a)
    await a.fireDue()
    await runsBecome('running')
    expect(await chats()).toHaveLength(1)
    await endChat(0)
    await runsBecome('completed')

    await advance(60, a)
    await a.fireDue()
    await chatCount(2)
  })

  it('runs when the last one ended after its profile closed', async () => {
    await saveJob(hourly)
    const a = await Profile.open('a')
    await a.fireDue()
    await chatCount(1)
    await a.close()
    await runsBecome('failed')
    await endChat(0)
    await a.reopen()
    await advance(60, a)
    await a.fireDue()
    await chatCount(2)
  })
})

describe('a run whose end could not be reported', () => {
  const hourly = { scheduleType: 'hourly', scheduleInterval: 1 }
  /** A run that ends while its profile cannot reach the server. */
  const endUnheard = async (profile: Profile, error?: string) => {
    await profile.fireDue()
    await chatCount(1)
    await runsBecome('running')
    await profile.offline(true)
    await endChat(0, error)
    // Longer than the profile tries to get back into the chat.
    await settle()
  }

  it('is reported again after a moment, with its answer', async () => {
    await saveJob(hourly)
    const a = await Profile.open('a')
    await endUnheard(a)
    expect(await statuses()).toEqual(['running'])
    await a.offline(false)
    await a.fireNext('report')
    await runsBecome('completed')
    expect((await runs())[0]?.result).toBe('the report')
    await until(async () => !(await a.alarms()).join().includes('report'))
  })

  it('is reported after hours of sleep, and the task runs again', async () => {
    await saveJob(hourly)
    const a = await Profile.open('a')
    await endUnheard(a)
    // Still nothing to be heard: it keeps trying.
    await a.fireNext('report')
    await settle()
    await advance(8 * 60, a)
    await a.offline(false)
    await a.fireDue()
    await chatCount(2)
    await runsBecome('completed', 'running')
  })

  it('does not hold up the task when it is never reported', async () => {
    await saveJob(hourly)
    await saveJob(hourly, 'job-2')
    const [a, b] = [await Profile.open('a'), await Profile.open('b')]
    // A run next to it that really takes hours.
    await b.fireDue('job-2')
    await chatCount(1)
    await a.fireDue()
    await chatCount(2)
    await runsBecome('running', 'running')
    await a.offline(true)
    await endChat(1)
    await settle()
    for (let hour = 1; hour <= 3; hour++) {
      await advance(60, a, b)
      await b.fireDue()
      await b.fireDue('job-2')
      await chatCount(2 + hour)
      await endChat(1 + hour)
      await until(
        async () =>
          (await statuses()).filter((each) => each === 'completed').length ===
          1 + hour,
      )
    }
    expect(
      (await statuses()).filter((each) => each === 'running'),
    ).toHaveLength(1)
    expect((await chats())[0]?.conversationId).toBeDefined()
  })

  it('goes on when only the connection to the chat breaks', async () => {
    await saveJob(hourly)
    const a = await Profile.open('a')
    await a.fireDue()
    await chatCount(1)
    await runsBecome('running')
    await a.breakChats()
    await settle()
    await a.breakChats()
    await settle()
    expect(await statuses()).toEqual(['running'])
    await endChat(0)
    await runsBecome('completed')
    expect((await runs())[0]?.result).toBe('the report')
    expect(await chats()).toHaveLength(1)
    expect((await a.alarms()).join()).not.toContain('retry')
  })

  it('retries with the agent that still works when it could not get back', async () => {
    await saveJob(hourly)
    const a = await Profile.open('a')
    await a.fireDue()
    await chatCount(1)
    await runsBecome('running')
    await a.offline(true)
    await a.breakChats()
    await until(async () => (await a.alarms()).join().includes('retry'))
    await a.offline(false)
    await a.fireNext('retry')
    await settle()
    expect(await statuses()).toEqual(['running'])
    expect(await chats()).toHaveLength(1)
    await endChat(0)
    await runsBecome('completed')
  })

  it('takes the answer of an agent that ended before the retry', async () => {
    await saveJob(hourly)
    const a = await Profile.open('a')
    await a.fireDue()
    await chatCount(1)
    await runsBecome('running')
    await a.offline(true)
    await a.breakChats()
    await until(async () => (await a.alarms()).join().includes('retry'))
    await endChat(0)
    await a.offline(false)
    await a.fireNext('retry')
    await runsBecome('completed')
    expect((await runs())[0]?.result).toBe('the report')
    expect(await chats()).toHaveLength(1)
  })

  it.each([
    ['before', true],
    ['after', false],
  ])(
    'does the task again when an older run got its answer %s its profile closed',
    async (_name, first) => {
      await saveJob(hourly)
      const a = await Profile.open('a')
      await a.fireDue()
      await chatCount(1)
      await runsBecome('running')
      if (first) {
        await a.offline(true)
        await endChat(0)
        await settle()
      }
      await a.close()
      await runsBecome(first ? 'completed' : 'failed')
      if (!first) await endChat(0)
      await a.reopen()
      void a.runNow()
      await chatCount(2)
      await endChat(1, 'provider broke')
      await a.fireNext('retry')
      await chatCount(3)
      await endChat(2)
      const older = first ? 'completed' : 'failed'
      await runsBecome('completed', ...[older, 'failed'].sort())
    },
  )

  it('keeps the result of the profile that took the run over', async () => {
    await saveJob(hourly)
    const [a, b] = [await Profile.open('a'), await Profile.open('b')]
    await a.fireDue()
    await chatCount(1)
    await runsBecome('running')
    await a.cutOff()
    await until(async () => (await a.alarms()).join().includes('report'))
    await runsBecome('failed')
    await advance(60, a, b)
    await b.fireDue()
    await runsBecome('running')
    // First while the other one is at it, then when it is done.
    await a.offline(false)
    await a.fireNext('report')
    await settle()
    expect(await statuses()).toEqual(['running'])
    await endChat(0)
    await runsBecome('completed')
    await settle()
    expect(await runs()).toHaveLength(1)
    expect((await runs())[0]).toMatchObject({
      status: 'completed',
      result: 'the report',
    })
    expect(await chats()).toHaveLength(1)
  })
})

describe('stopping a scheduled run', () => {
  const hourly = { scheduleType: 'hourly', scheduleInterval: 1 }
  const endedChats = () => call<string[]>('/test/ended-chats')
  const chatIds = async () => (await chats()).map((chat) => chat.conversationId)

  it('ends the work of the agent, and no retry follows', async () => {
    await saveJob(hourly)
    const a = await Profile.open('a')
    await a.fireDue()
    await chatCount(1)
    await runsBecome('running')
    const [run] = await runs()
    expect(await a.stop(run?.id ?? '')).toEqual({ success: true })
    expect(await endedChats()).toEqual(await chatIds())
    await runsBecome('failed')
    expect((await runs())[0]?.error).toBe('Cancelled by user')
    await settle()
    expect((await a.alarms()).join()).not.toContain('retry')
    expect(await a.notifications()).toEqual([])

    // The next one runs at its time, without the old one beside it.
    await advance(60, a)
    await a.fireDue()
    await chatCount(2)
    expect(await endedChats()).toHaveLength(1)
  })

  it('works from another profile', async () => {
    await saveJob(hourly)
    const [a, b] = [await Profile.open('a'), await Profile.open('b')]
    await a.fireDue()
    await chatCount(1)
    await runsBecome('running')
    const id = (await runs())[0]?.id ?? ''
    expect(await b.stop(id)).toEqual({ success: true })
    expect(await endedChats()).toEqual(await chatIds())
    await settle()
    expect((await runs())[0]).toMatchObject({
      status: 'failed',
      error: 'Cancelled by user',
    })
    expect((await a.alarms()).join()).not.toContain('retry')
    expect(await a.notifications()).toEqual([])
    // A second click changes nothing.
    expect(await b.stop(id)).toEqual({ success: true })

    await advance(60, a, b)
    await b.fireDue()
    await a.fireDue()
    await chatCount(2)
    await runsBecome('failed', 'running')
  })

  it('frees the task of a run nobody knows any more', async () => {
    await saveJob()
    const [a, b] = [await Profile.open('a'), await Profile.open('b')]
    await a.fireDue()
    await chatCount(1)
    await runsBecome('running')
    // The agent is done, but the profile never gets to say so.
    await a.offline(true)
    await endChat(0)
    await settle()
    expect(await statuses()).toEqual(['running'])
    const id = (await runs())[0]?.id ?? ''
    expect(await b.stop(id)).toEqual({ success: true })
    expect(await statuses()).toEqual(['failed'])
    const second = b.runNow()
    await chatCount(2)
    await endChat(1)
    expect(await second).toEqual({ success: true })
  })

  it('ends an agent that was only just being started', async () => {
    await saveJob()
    await call('/test/delay-chats', 'POST', { ms: 500 })
    const a = await Profile.open('a')
    await a.fireDue()
    await runsBecome('running')
    await a.stop((await runs())[0]?.id ?? '')
    await runsBecome('failed')
    await Bun.sleep(700)
    expect(await endedChats()).toEqual(await chatIds())
    expect(await chats()).toHaveLength(1)
  })

  it('happens when its task is deleted, in whatever profile it runs', async () => {
    await saveJob({ maxRetries: 0 })
    await saveJob({}, 'job-2')
    const [a, b] = [await Profile.open('a'), await Profile.open('b')]
    await a.fireDue()
    await chatCount(1)
    await b.fireDue('job-2')
    await chatCount(2)
    await call(`/scheduled-jobs/${JOB_ID}`, 'DELETE')
    const first = (await chatIds()).slice(0, 1)
    await until(async () => (await endedChats()).length > 0)
    await settle()
    expect(await endedChats()).toEqual(first)
    // The history went with the task, so there is nothing left to report to.
    await until(async () => !(await a.alarms()).join().includes('report'))
    // Nobody wants to hear that a deleted task failed.
    expect(await a.notifications()).toEqual([])
    expect((await a.alarms()).join()).not.toContain('retry')
  })

  it('happens when its task is deleted while the agent is being started', async () => {
    await saveJob()
    await call('/test/delay-chats', 'POST', { ms: 500 })
    const a = await Profile.open('a')
    await a.fireDue()
    await runsBecome('running')
    await call(`/scheduled-jobs/${JOB_ID}`, 'DELETE')
    await until(async () => (await chats()).length > 0)
    await until(async () => (await endedChats()).length > 0)
    expect(await endedChats()).toEqual(await chatIds())
  })

  it('does not happen when the profile closes', async () => {
    await saveJob()
    const [a, b] = [await Profile.open('a'), await Profile.open('b')]
    await a.fireDue()
    await chatCount(1)
    await b.fireDue()
    await a.close()
    await runsBecome('failed')
    await b.fireNext('watch')
    await runsBecome('running')
    expect(await endedChats()).toEqual([])
  })
})

describe('what Roo tells about a download of a task', () => {
  const told = () =>
    until(async () => (await runs()).find((run) => run.notices?.length))

  it('reaches that run and every open page after the end', async () => {
    await saveJob({}, 'job-1')
    await saveJob({}, 'job-2')
    const [a, b] = [await Profile.open('a'), await Profile.open('b')]
    await a.fireDue('job-1')
    await chatCount(1)
    await b.fireDue('job-2')
    await chatCount(2)
    // The app names no mode, so the server runs the task with Full access.
    expect((await chats()).map((chat) => chat.accessMode)).toEqual([
      undefined,
      undefined,
    ])
    await endChat(0)
    await endChat(1)
    await runsBecome('completed', 'completed')
    await settle()
    const before = await runs()
    const revisions = [a.revision(), b.revision()]

    await tell(0, 'Careful')
    const run = await told()
    expect(await runs()).toEqual(
      before.map((other) =>
        other.id === run.id
          ? { ...other, notices: ['Careful'], updatedAt: expect.any(Number) }
          : other,
      ) as Run[],
    )
    await until(async () => a.revision() > revisions[0])
    await until(async () => b.revision() > revisions[1])
  })

  it('reaches a run that failed', async () => {
    await saveJob()
    const a = await Profile.open('a')
    await a.fireDue()
    await chatCount(1)
    await endChat(0, 'the site is down')
    await runsBecome('failed')
    await tell(0, 'Careful')
    expect(await told()).toMatchObject({
      status: 'failed',
      result: 'the site is down',
      notices: ['Careful'],
    })
  })

  it('is there when the profile was closed meanwhile', async () => {
    await saveJob()
    const a = await Profile.open('a')
    await a.fireDue()
    await chatCount(1)
    await endChat(0)
    await runsBecome('completed')
    await settle()
    await a.close()
    const revision = a.revision()
    await tell(0, 'Careful')
    await told()
    await a.reopen()
    await a.startup()
    await until(async () => a.revision() > revision)
    await settle()
    expect(await told()).toMatchObject({
      status: 'completed',
      result: 'the report',
      notices: ['Careful'],
    })
  })

  it('stays with a run that another profile takes over', async () => {
    await saveJob()
    const [a, b] = [await Profile.open('a'), await Profile.open('b')]
    await a.fireDue()
    await chatCount(1)
    await b.fireDue()
    await tell(0, 'Careful')
    await told()
    await a.close()
    await until(async () => (await runs())[0]?.error?.startsWith('Interrupted'))
    await b.fireNext('watch')
    await runsBecome('running')
    await endChat(0)
    await runsBecome('completed')
    const [run] = await runs()
    expect(run.notices).toEqual(['Careful'])
    // Part of the answer already, so the page shows it once.
    expect(run.result).toContain('Careful')
  })
})

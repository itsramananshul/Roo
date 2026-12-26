import { describe, expect, it } from 'bun:test'
import { createUpdatesRoutes } from '../../../src/api/routes/updates'
import {
  MAC_EXTENSION_ORIGIN,
  NATIVE_EXTENSION_ORIGIN,
} from '../../../src/api/utils/cors'
import type { DownloadsBrowser } from '../../../src/lib/updates/open-downloads'
import type { UpdateService } from '../../../src/lib/updates/update-service'

/** Downloads as Chrome's extension API describes them. */
const running = { state: 'in_progress', paused: false, canResume: false }
const paused = { state: 'in_progress', paused: true, canResume: true }
const interrupted = { state: 'interrupted', paused: false, canResume: true }
const failed = { state: 'interrupted', paused: false, canResume: false }
const complete = { state: 'complete', paused: false, canResume: false }

interface Profile {
  downloads: (typeof running)[]
  /** No answer comes, as from a stuck extension. */
  fails?: boolean
  extension?: string | null
  /** Incognito and guest windows are not in the browser's list of profiles. */
  listed?: boolean
}

/** A browser with these profiles open, and the routes in front of it. */
function setup(profiles: Profile[], options: { busy?: boolean } = {}) {
  const done: string[] = []
  const browser = {
    Browser: {
      getProfiles: async () => ({
        profiles: [
          ...profiles.flatMap((profile, i) =>
            profile.listed === false
              ? []
              : [{ loaded: true, browserContextId: `profile-${i}` }],
          ),
          { loaded: false },
        ],
      }),
      close: async () => done.push('quit'),
    },
    Target: {
      getTargets: async () => ({
        targetInfos: profiles.flatMap((profile, i) => [
          {
            type: 'page',
            url: 'https://example.com/',
            targetId: `page-${i}`,
            browserContextId: `profile-${i}`,
          },
          {
            type: 'service_worker',
            url: 'chrome-extension://somebodyelse/worker.js',
            targetId: `other-${i}`,
            browserContextId: `profile-${i}`,
          },
          ...(profile.extension === null
            ? []
            : [
                {
                  type: 'service_worker',
                  url: `${profile.extension ?? MAC_EXTENSION_ORIGIN}/background.js`,
                  targetId: String(i),
                  browserContextId: `profile-${i}`,
                },
              ]),
        ]),
      }),
      attachToTarget: async ({ targetId }: { targetId: string }) => ({
        sessionId: targetId,
      }),
      detachFromTarget: async () => {},
    },
    session: (id: string) => ({
      Runtime: {
        evaluate: async ({ expression }: { expression: string }) => {
          const { downloads, fails } = profiles[Number(id)]
          if (fails) throw new Error('Target closed')
          const search = async (query: { state?: string }) =>
            downloads.filter(({ state }) => state === (query.state ?? state))
          const run = new Function('chrome', `return ${expression}`)
          return { result: { value: await run({ downloads: { search } }) } }
        },
      },
    }),
  } as unknown as DownloadsBrowser & {
    Browser: { close(): Promise<unknown> }
  }
  const routes = createUpdatesRoutes({
    service: {
      isQuitSecret: async (secret?: string) => secret === 'right',
      install: async () => {
        done.push('install')
        return { started: true, platform: 'darwin' }
      },
    } as unknown as UpdateService,
    activity: { isBusy: () => options.busy ?? false } as never,
    browserSession: { protocol: browser },
  })
  const post = async (path: string) => {
    const response = await routes.request(path, {
      method: 'POST',
      headers: { 'X-Roo-Quit-Secret': 'right' },
    })
    return { status: response.status, body: await response.json() }
  }
  return { post, done, routes }
}

const idle: Profile = { downloads: [] }

describe('installing while downloads are unfinished', () => {
  it('installs when no profile has a download', async () => {
    const { post, done } = setup([
      idle,
      { downloads: [], extension: NATIVE_EXTENSION_ORIGIN },
    ])
    expect((await post('/install')).status).toBe(202)
    expect(done).toEqual(['install'])
  })

  it('names the downloads of every open profile', async () => {
    for (const download of [running, paused]) {
      const { post, done } = setup([idle, { downloads: [failed, download] }])
      expect(await post('/install')).toEqual({
        status: 409,
        body: {
          downloads: true,
          error:
            "A download isn't finished and would stop. Let it finish, then install.",
        },
      })
      expect(done).toEqual([])
    }
    const { post, done } = setup([
      { downloads: [running, paused, complete] },
      { downloads: [running, interrupted] },
    ])
    expect((await post('/install')).body.error).toBe(
      "3 downloads aren't finished and would stop. Let them finish, then install.",
    )
    expect(done).toEqual([])
  })

  // Closing changes nothing for them: they have already stopped.
  it('does not hold the update for interrupted, failed or finished downloads', async () => {
    const { post, done } = setup([
      { downloads: [interrupted] },
      { downloads: [failed, complete] },
    ])
    expect((await post('/install')).status).toBe(202)
    expect((await post('/quit')).status).toBe(200)
    expect(done).toEqual(['install', 'quit'])
  })

  it('says so when it cannot see the downloads of a window', async () => {
    const blind: Profile[] = [
      { downloads: [], extension: null, listed: false },
      { downloads: [], extension: null },
      { downloads: [], fails: true },
    ]
    for (const profile of blind) {
      const { post, done } = setup([idle, profile])
      const { status, body } = await post('/install')
      expect(status).toBe(409)
      expect(body.downloads).toBe(true)
      expect(body.error).toContain(
        "can't see the downloads of every open window",
      )
      expect(done).toEqual([])
    }
  })

  it('goes on once the downloads may stop, but still asks about a busy agent', async () => {
    const { post, done } = setup([{ downloads: [running] }], { busy: true })
    const busy = await post('/install?downloads=stop')
    expect(busy.status).toBe(409)
    expect(busy.body.downloads).toBeUndefined()
    expect((await post('/install?downloads=stop&force=1')).status).toBe(202)
    expect(done).toEqual(['install'])
  })
})

describe('quitting for the install helper', () => {
  it('quits when no profile has a download', async () => {
    const { post, done } = setup([idle, idle])
    expect((await post('/quit')).status).toBe(200)
    expect(done).toEqual(['quit'])
  })

  // The browser would ask about them, paused ones included, and stand still.
  it('never quits while a download is unfinished or may be', async () => {
    for (const profile of [
      { downloads: [running] },
      { downloads: [paused] },
      { downloads: [], fails: true },
      { downloads: [], extension: null, listed: false },
    ]) {
      const { post, done } = setup([idle, profile])
      expect((await post('/quit')).status).toBe(409)
      expect(done).toEqual([])
    }
  })
})

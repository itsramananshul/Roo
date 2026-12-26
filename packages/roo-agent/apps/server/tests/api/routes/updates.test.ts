import { describe, expect, it } from 'bun:test'
import { createUpdatesRoutes } from '../../../src/api/routes/updates'
import {
  MAC_EXTENSION_ORIGIN,
  NATIVE_EXTENSION_ORIGIN,
} from '../../../src/api/utils/cors'
import type { DownloadsBrowser } from '../../../src/lib/updates/open-downloads'
import type { UpdateService } from '../../../src/lib/updates/update-service'

interface Profile {
  /** One entry per unfinished download: whether it is paused. */
  downloads: boolean[]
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
        evaluate: async () => {
          const { downloads, fails } = profiles[Number(id)]
          if (fails) throw new Error('Target closed')
          return { result: { value: downloads } }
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

describe('installing while downloads run', () => {
  it('installs when no profile has a download', async () => {
    const { post, done } = setup([
      idle,
      { downloads: [], extension: NATIVE_EXTENSION_ORIGIN },
    ])
    expect((await post('/install')).status).toBe(202)
    expect(done).toEqual(['install'])
  })

  it('names the downloads of every open profile', async () => {
    const one = setup([idle, { downloads: [false] }])
    expect(await one.post('/install')).toEqual({
      status: 409,
      body: {
        downloads: true,
        error:
          'A download is still running and would stop. Let it finish, then install.',
      },
    })
    const three = setup([
      { downloads: [false, true] },
      { downloads: [false, false] },
    ])
    expect((await three.post('/install')).body.error).toStartWith(
      '3 downloads are still running',
    )
    expect([...one.done, ...three.done]).toEqual([])
  })

  it('does not hold the update for paused downloads', async () => {
    const { post } = setup([{ downloads: [true] }])
    expect((await post('/install')).status).toBe(202)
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
    const { post, done } = setup([{ downloads: [false] }], { busy: true })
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
      { downloads: [false] },
      { downloads: [true] },
      { downloads: [], fails: true },
      { downloads: [], extension: null, listed: false },
    ]) {
      const { post, done } = setup([idle, profile])
      expect((await post('/quit')).status).toBe(409)
      expect(done).toEqual([])
    }
  })
})

import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { type Actor, actingFor, currentActor } from './actor'
import type { AgentCommand, CdpConnection } from './connection'
import { causeTiming, DownloadCauses } from './download-causes'
import type { PageManager } from './pages'
import type { Cause } from './tab-journal'

type Handler = (params: unknown, sessionId: string) => void

const timing = { ...causeTiming }
const BY_USER: Cause = { by: 'user' }
const BY_AGENT: Cause = { by: 'agent', agentId: 'agent' }
const UNCLEAR: Cause = { by: 'unclear', agentId: 'agent' }
const FILE = 'https://files.example/setup.exe'

beforeEach(() => {
  Object.assign(causeTiming, { settleMs: 10, retryMs: [5], prepareMs: 60 })
})
afterEach(() => {
  Object.assign(causeTiming, timing)
})

/**
 * A browser with the user's tabs `T1` and `T2`, that reports what happens in
 * the order the real one was seen to.
 */
function browser(options: { reports?: 'fail' | 'hang' } = {}) {
  const handlers = new Map<string, Handler[]>()
  const tabs = new Map<string, string>()
  const bindings = new Map<string, string>()
  let watcher:
    | ((command: AgentCommand) => Promise<void> | undefined)
    | undefined
  let epoch = 0
  let next = 0

  const listen = (event: string, handler: Handler) => {
    handlers.set(event, [...(handlers.get(event) ?? []), handler])
    return () => {}
  }
  const emit = (event: string, params: unknown, sessionId = '') => {
    for (const handler of handlers.get(event) ?? []) handler(params, sessionId)
  }
  const domain = (name: string) => ({
    on: (event: string, handler: Handler) =>
      listen(`${name}.${event}`, handler),
  })
  const connection = {
    Browser: domain('Browser'),
    Target: domain('Target'),
    onSessionEvent: (event: string, handler: Handler) =>
      listen(`page:${event}`, handler),
    connectionEpoch: () => epoch,
    watchAgentCommands: (to: typeof watcher) => {
      watcher = to
    },
    session: (sessionId: string) => ({
      Page: {
        enable: async () => {},
        addScriptToEvaluateOnNewDocument: async () => ({ identifier: '1' }),
        removeScriptToEvaluateOnNewDocument: async () => {},
      },
      Runtime: {
        enable: async () => {
          if (options.reports === 'fail') throw new Error('gone')
          if (options.reports === 'hang') await new Promise(() => {})
        },
        addBinding: async ({ name }: { name: string }) => {
          expect(currentActor()).toBeUndefined()
          bindings.set(sessionId, name)
        },
        removeBinding: async () => {},
      },
    }),
  } as unknown as CdpConnection
  const sessionOf = (targetId: string) => `${targetId}-s${epoch}`
  const attach = (targetId: string) => {
    emit('Target.attachedToTarget', {
      sessionId: sessionOf(targetId),
      targetInfo: { targetId, type: 'page' },
    })
  }
  const pages = {
    getInfoByTarget: (targetId: string) =>
      tabs.has(targetId) ? { pageId: targetId, targetId } : undefined,
    list: async () =>
      [...tabs.keys()].map((id) => ({ pageId: id, targetId: id })),
    getSession: async (targetId: string) => ({
      sessionId: sessionOf(targetId),
    }),
  } as unknown as PageManager
  const causes = new DownloadCauses(connection, pages, async (frameId) =>
    tabs.has(frameId) ? { targetId: frameId } : undefined,
  )
  const page = (event: string, params: unknown, tab: string) =>
    emit(`page:${event}`, params, sessionOf(tab))
  const report = (tab: string, type: string, more: object = {}) => {
    const name = bindings.get(sessionOf(tab))
    if (!name) return
    const payload = JSON.stringify({ type, at: Date.now(), ...more })
    page('Runtime.bindingCalled', { name, payload, executionContextId: 1 }, tab)
  }

  /** The browser begins a download; the result says who it is put down to. */
  const download = async (frameId: string, url = FILE) => {
    const guid = `g${next++}`
    emit('Browser.downloadWillBegin', { guid, frameId, url })
    return await causes.causeOf(guid)
  }
  /** What a page and the browser say when a link to a file is followed. */
  const follow = (tab: string, url: string, direct: boolean) => {
    report(tab, 'navigate', { url, direct, save: false })
    const asked = { frameId: tab, url, disposition: 'currentTab' }
    page('Page.frameRequestedNavigation', asked, tab)
    const started = { frameId: tab, url, navigationType: 'differentDocument' }
    page('Page.frameStartedNavigating', started, tab)
  }
  const click = (tab: string, x: number, y: number, link?: string) => {
    report(tab, 'pointerdown', { x, y })
    report(tab, 'pointerup', { x, y })
    report(tab, 'click', { x, y, link })
    if (link) follow(tab, link, true)
  }
  /** A command of an agent; `effect` is what the browser does with it. */
  const send = async (
    method: string,
    params: Record<string, unknown>,
    sessionId?: string,
    effect: () => unknown = () => undefined,
    actor: Actor = { id: 'agent', acting: true },
  ) => {
    const answer = Promise.withResolvers<unknown>()
    await actingFor(actor, () =>
      watcher?.({
        actor,
        method,
        params: () => params,
        sessionId,
        answer: answer.promise,
      }),
    )
    const result = effect()
    answer.resolve(result)
    return result
  }
  const addTab = (targetId: string, url: string, openerId?: string) => {
    tabs.set(targetId, url)
    const targetInfo = { targetId, type: 'page', url, openerId }
    emit('Target.targetCreated', { targetInfo })
    attach(targetId)
  }
  addTab('T1', 'https://one.example/')
  addTab('T2', 'https://two.example/')
  return {
    causes,
    download,
    addTab,
    page,
    report,
    /** The user, with the real mouse. */
    his: {
      click: (tab: string, link?: string) => click(tab, 300, 300, link),
      addressBar: (tab: string, url: string) =>
        page(
          'Page.frameStartedNavigating',
          { frameId: tab, url, navigationType: 'differentDocument' },
          tab,
        ),
    },
    agent: {
      send,
      click: async (tab: string, link?: string) => {
        const at = { x: 10, y: 10 }
        const mouse = 'Input.dispatchMouseEvent'
        const session = sessionOf(tab)
        await send(mouse, { type: 'mousePressed', ...at }, session, () =>
          report(tab, 'pointerdown', at),
        )
        await send(mouse, { type: 'mouseReleased', ...at }, session, () => {
          report(tab, 'pointerup', at)
          report(tab, 'click', { ...at, link })
          if (link) follow(tab, link, true)
        })
      },
      /** A script in the page; `effect` is what it does there. */
      script: (tab: string, effect?: () => void) =>
        send('Runtime.evaluate', { expression: '1' }, sessionOf(tab), effect),
      navigate: (tab: string, url: string) =>
        send('Page.navigate', { url }, sessionOf(tab), () => {
          const started = { frameId: tab, url, navigationType: 'other' }
          page('Page.frameStartedNavigating', started, tab)
        }),
    },
    follow,
    sessionOf,
    detach: (tab: string) =>
      emit('Target.detachedFromTarget', { sessionId: sessionOf(tab) }),
    reconnect: () => {
      epoch++
      for (const tab of tabs.keys()) attach(tab)
    },
  }
}

describe("a download is the user's", () => {
  it('in a tab no agent has touched', async () => {
    const t = browser()
    await t.agent.click('T2')
    expect(await t.download('T1')).toEqual(BY_USER)
  })

  it('when he clicks it in a tab the agent works in, at the same time', async () => {
    const t = browser()
    await t.agent.click('T1')
    await t.agent.script('T1')
    t.his.click('T1', FILE)
    expect(await t.download('T1')).toEqual(BY_USER)
    await t.agent.click('T1')
    t.his.click('T1', FILE)
    expect(await t.download('T1')).toEqual(BY_USER)
  })

  it('from the address bar and in a tab he opens from there', async () => {
    const t = browser()
    await t.agent.script('T1')
    t.his.addressBar('T1', FILE)
    expect(await t.download('T1')).toEqual(BY_USER)

    await Bun.sleep(40)
    t.his.click('T1')
    const opened = { url: FILE, userGesture: true }
    t.page('Page.windowOpen', opened, 'T1')
    t.addTab('T3', FILE, 'T1')
    expect(await t.download('T3')).toEqual(BY_USER)
  })

  it('when the last thing an agent did there is long ago', async () => {
    for (const isWorking of [false, true]) {
      const t = browser()
      t.causes.isWorking = () => isWorking
      await t.agent.script('T1')
      causeTiming.forgetMs = 1
      await Bun.sleep(5)
      // Nothing says how it began.
      expect(await t.download('T1')).toEqual(isWorking ? BY_AGENT : BY_USER)
      causeTiming.forgetMs = timing.forgetMs
    }
  })
})

describe("a download is the agent's", () => {
  it('when its click or its navigation starts it', async () => {
    const t = browser()
    t.his.click('T1')
    await t.agent.click('T1', FILE)
    expect(await t.download('T1')).toEqual(BY_AGENT)
    t.his.click('T1')
    await t.agent.navigate('T1', FILE)
    expect(await t.download('T1')).toEqual(BY_AGENT)
  })

  it('when its script clicks a link in his tab', async () => {
    const t = browser()
    await t.agent.script('T1', () => t.follow('T1', FILE, false))
    expect(await t.download('T1')).toEqual(BY_AGENT)
  })

  it('when its script lets the page do it later', async () => {
    const t = browser()
    await t.agent.script('T1')
    await Bun.sleep(150)
    t.follow('T1', FILE, false)
    expect(await t.download('T1')).toEqual(BY_AGENT)
  })

  it('in a tab it opens, and one its click opens', async () => {
    const t = browser()
    await t.agent.send('Target.createTarget', { url: FILE }, undefined, () => {
      t.addTab('T3', FILE)
      return { targetId: 'T3' }
    })
    expect(await t.download('T3')).toEqual(BY_AGENT)

    await t.agent.click('T1')
    t.page('Page.windowOpen', { url: FILE, userGesture: true }, 'T1')
    t.addTab('T4', FILE, 'T1')
    expect(await t.download('T4')).toEqual(BY_AGENT)
  })
})

describe('a download is unclear', () => {
  it('when a script does it in a tab where he has clicked lately', async () => {
    const t = browser()
    await t.agent.click('T1')
    t.his.click('T1')
    await Bun.sleep(150)
    await t.agent.script('T1', () => t.follow('T1', FILE, false))
    expect(await t.download('T1')).toEqual(UNCLEAR)
  })

  it('when both were at work and the page does it later', async () => {
    const t = browser()
    await t.agent.script('T1')
    t.his.click('T1')
    await Bun.sleep(150)
    t.follow('T1', FILE, false)
    expect(await t.download('T1')).toEqual(UNCLEAR)
  })

  it('when the page could not be watched', async () => {
    for (const reports of ['fail', 'hang'] as const) {
      const t = browser({ reports })
      const before = Date.now()
      await t.agent.script('T1')
      expect(Date.now() - before).toBeLessThan(1_000)
      expect(await t.download('T1')).toEqual(UNCLEAR)
    }
  })

  it('when the connection was gone, until the page is watched again', async () => {
    for (const how of ['detach', 'reconnect'] as const) {
      const t = browser()
      await t.agent.script('T1')
      if (how === 'detach') t.detach('T1')
      else t.reconnect()
      expect(await t.download('T1')).toEqual(UNCLEAR)
      if (how === 'detach') continue
      await t.agent.click('T1', FILE)
      expect(await t.download('T1')).toEqual(BY_AGENT)
      t.his.click('T1', FILE)
      expect(await t.download('T1')).toEqual(BY_USER)
    }
  })

  it('in a frame nobody can place, after work outside of tabs', async () => {
    const t = browser()
    expect(await t.download('nowhere')).toEqual(BY_USER)
    await t.agent.send('Runtime.evaluate', {}, 'a-worker')
    expect(await t.download('nowhere')).toEqual(UNCLEAR)
    expect(await t.download('T1')).toEqual(BY_USER)
  })
})

it('takes no notice of commands that only read', async () => {
  const t = browser()
  const reading: Actor = { id: 'agent', acting: false }
  const session = t.sessionOf('T1')
  await t.agent.send('Runtime.evaluate', {}, session, undefined, reading)
  await t.agent.send('Page.captureScreenshot', {}, session)
  await t.agent.send(
    'Input.dispatchMouseEvent',
    { type: 'mouseMoved' },
    session,
  )
  expect(await t.download('T1')).toEqual(BY_USER)
})

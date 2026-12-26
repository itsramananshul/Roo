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
const DIRECT: Cause = { ...UNCLEAR, agentDid: 'direct' }
const LIKELY: Cause = { ...UNCLEAR, agentDid: 'likely' }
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
  /** Pages somebody has clicked or typed in, by their session. */
  const used = new Set<string>()
  /** Whether a click reaches anything that answers it. */
  const world = { answers: true }
  /** Where the page script runs, by session. */
  const scripts = new Map<string, number>()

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
        addScriptToEvaluateOnNewDocument: async () => {
          scripts.set(sessionId, (scripts.get(sessionId) ?? 0) + 1)
          return { identifier: '1' }
        },
        removeScriptToEvaluateOnNewDocument: async () => {
          scripts.set(sessionId, (scripts.get(sessionId) ?? 0) - 1)
        },
        createIsolatedWorld: async () => ({ executionContextId: 7 }),
      },
      DOMDebugger: {
        // As the browser does: only those of the world the object is from.
        getEventListeners: async ({ objectId }: { objectId: string }) => ({
          listeners:
            world.answers && objectId === 'in the page'
              ? [{ type: 'click' }]
              : [],
        }),
      },
      DOM: {
        describeNode: async () => ({ node: { backendNodeId: 1 } }),
        resolveNode: async () => ({ object: { objectId: 'in the page' } }),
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
        removeBinding: async () => {
          bindings.delete(sessionId)
        },
        evaluate: async ({ expression }: { expression: string }) => ({
          result: expression.includes('userActivation')
            ? { value: used.has(sessionId) }
            : { objectId: 'nodes' },
        }),
        getProperties: async () => ({
          result: [
            {
              value: { subtype: 'node', objectId: 'n', description: 'button' },
            },
          ],
        }),
        releaseObjectGroup: async () => {},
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
    report(tab, 'click', { x, y, link, onControl: true })
    used.add(sessionOf(tab))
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
    world,
    scriptsIn: (tab: string) => scripts.get(sessionOf(tab)) ?? 0,
    commit: (tab: string) =>
      page('Page.frameNavigated', { frame: { id: tab } }, tab),
    openByAgent: (tab: string, url: string) =>
      send('Target.createTarget', { url }, undefined, () => {
        addTab(tab, url)
        return { targetId: tab }
      }),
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
      expect(await t.download('T1')).toEqual(isWorking ? LIKELY : BY_USER)
      causeTiming.forgetMs = timing.forgetMs
    }
  })
})

describe("a download is surely the agent's", () => {
  it('only in a page he has neither opened nor used', async () => {
    const page = 'https://three.example/'
    const starts = {
      click: (t: ReturnType<typeof browser>, tab: string) =>
        t.agent.click(tab, FILE),
      navigation: (t: ReturnType<typeof browser>, tab: string) =>
        t.agent.navigate(tab, FILE),
      script: (t: ReturnType<typeof browser>, tab: string) =>
        t.agent.script(tab, () => t.follow(tab, FILE, false)),
      timer: async (t: ReturnType<typeof browser>, tab: string) => {
        await t.agent.script(tab)
        await Bun.sleep(150)
        t.follow(tab, FILE, false)
      },
    }
    for (const [how, start] of Object.entries(starts)) {
      const isDirect = how === 'click' || how === 'navigation'
      const t = browser()
      await t.openByAgent('T3', page)
      await start(t, 'T3')
      expect(await t.download('T3')).toEqual(BY_AGENT)
      // He has opened this one.
      await start(t, 'T1')
      expect(await t.download('T1')).toEqual(isDirect ? DIRECT : LIKELY)
      // And clicked in this one.
      t.his.click('T3')
      await Bun.sleep(5)
      await start(t, 'T3')
      expect(await t.download('T3')).toMatchObject(UNCLEAR)
    }
  })

  it('in a tab it opens on the file, and one its page opens', async () => {
    const t = browser()
    await t.openByAgent('T3', FILE)
    expect(await t.download('T3')).toEqual(BY_AGENT)

    await t.openByAgent('T4', 'https://three.example/')
    await t.agent.click('T4')
    t.page('Page.windowOpen', { url: FILE, userGesture: true }, 'T4')
    t.addTab('T5', FILE, 'T4')
    expect(await t.download('T5')).toEqual(BY_AGENT)

    await t.agent.click('T1')
    t.page('Page.windowOpen', { url: FILE, userGesture: true }, 'T1')
    t.addTab('T6', FILE, 'T1')
    expect(await t.download('T6')).toMatchObject(UNCLEAR)
  })
})

describe('a download is unclear', () => {
  it('when both were at work and the page does it later', async () => {
    const t = browser()
    t.world.answers = false
    await t.agent.script('T1')
    t.his.click('T1')
    await Bun.sleep(150)
    t.follow('T1', FILE, false)
    expect(await t.download('T1')).toMatchObject(UNCLEAR)
  })

  it('unless his click came last and something answered it', async () => {
    const t = browser()
    await t.agent.script('T1')
    await Bun.sleep(80)
    t.his.click('T1')
    await Bun.sleep(150)
    t.follow('T1', FILE, false)
    expect(await t.download('T1')).toEqual(BY_USER)
  })

  it('when a logpoint of the agent runs, also after a reload', async () => {
    const t = browser()
    const breakpoint = 'Debugger.setBreakpointByUrl'
    await t.agent.send(breakpoint, {}, t.sessionOf('T1'))
    await Bun.sleep(20)
    t.follow('T1', FILE, false)
    expect(await t.download('T1')).toMatchObject(UNCLEAR)
    t.page(
      'Page.frameStartedNavigating',
      { frameId: 'T1', url: 'https://one.example/', navigationType: 'reload' },
      'T1',
    )
    t.commit('T1')
    await Bun.sleep(20)
    t.follow('T1', FILE, false)
    expect(await t.download('T1')).toMatchObject(UNCLEAR)
  })

  it('when the page could not be watched', async () => {
    for (const reports of ['fail', 'hang'] as const) {
      const t = browser({ reports })
      const before = Date.now()
      await t.agent.script('T1')
      expect(Date.now() - before).toBeLessThan(1_000)
      expect(await t.download('T1')).toEqual(LIKELY)
      await t.openByAgent('T3', 'https://three.example/')
      await t.agent.script('T3')
      expect(await t.download('T3')).toEqual(LIKELY)
    }
  })

  it('when the connection was gone, until the page is watched again', async () => {
    for (const how of ['detach', 'reconnect'] as const) {
      const t = browser()
      await t.openByAgent('T3', 'https://three.example/')
      await t.agent.script('T3')
      if (how === 'detach') t.detach('T3')
      else t.reconnect()
      expect(await t.download('T3')).toEqual(LIKELY)
      if (how === 'detach') continue
      await t.agent.click('T3', FILE)
      expect(await t.download('T3')).toEqual(DIRECT)
      t.his.click('T3', FILE)
      expect(await t.download('T3')).toEqual(BY_USER)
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

describe('the script in the page', () => {
  const page = 'https://three.example/'

  it('stays while the agent works and goes a while after', async () => {
    causeTiming.reportMs = 40
    const t = browser()
    let isWorking = true
    t.causes.isWorking = () => isWorking
    await t.openByAgent('T3', page)
    await t.agent.script('T3')
    await Bun.sleep(80)
    expect(t.scriptsIn('T3')).toBe(1)
    isWorking = false
    await t.causes.agentEnded('agent')
    expect(t.scriptsIn('T3')).toBe(1)
    await Bun.sleep(80)
    expect(t.scriptsIn('T3')).toBe(0)
    // He may have done something there since.
    expect(await t.download('T3')).toMatchObject(UNCLEAR)
    isWorking = true
    await t.agent.script('T3')
    expect(t.scriptsIn('T3')).toBe(1)
  })

  it('goes when he opens another page there', async () => {
    const t = browser()
    t.causes.isWorking = () => true
    await t.openByAgent('T3', page)
    await t.agent.script('T3')
    await t.agent.navigate('T3', `${page}two`)
    t.commit('T3')
    await Bun.sleep(30)
    expect(t.scriptsIn('T3')).toBe(1)
    t.his.addressBar('T3', `${page}his`)
    t.commit('T3')
    await Bun.sleep(30)
    expect(t.scriptsIn('T3')).toBe(0)
    expect(await t.download('T3')).toEqual(BY_USER)
  })

  it('goes at once when the chat is deleted or the server stops', async () => {
    const t = browser()
    await t.openByAgent('T3', page)
    await t.openByAgent('T4', page)
    await t.causes.agentEnded('agent', true)
    expect([t.scriptsIn('T3'), t.scriptsIn('T4')]).toEqual([0, 0])
    // The browser knows that nobody has touched the one, but the other.
    t.his.click('T4')
    expect(await t.download('T3')).toEqual(BY_AGENT)
    expect(await t.download('T4')).toMatchObject(UNCLEAR)

    const stopped = browser()
    await stopped.agent.script('T1')
    await stopped.causes.stop()
    expect(stopped.scriptsIn('T1')).toBe(0)
  })
})

it('does not let an agent give a page the controls of the browser', async () => {
  const t = browser()
  const method = 'Target.exposeDevToolsProtocol'
  await expect(t.agent.send(method, { targetId: 'T1' })).rejects.toThrow(method)
  const send = (message: string) =>
    t.agent.send('Target.sendMessageToTarget', { message })
  const direct = JSON.stringify({ id: 1, method })
  const nested = JSON.stringify({
    id: 1,
    method: 'Target.sendMessageToTarget',
    params: { message: direct },
  })
  for (const message of [direct, nested]) {
    await expect(send(message)).rejects.toThrow(method)
    // The browser reads an escaped letter as the letter.
    const escaped = message.replaceAll('expose', '\\u0065xpose')
    expect(escaped).not.toContain(method)
    await expect(send(escaped)).rejects.toThrow(method)
    await expect(send(`${escaped},`)).rejects.toThrow(method)
  }
  // Only its name counts, not a text that mentions it.
  const harmless = { id: 1, method: 'Page.enable', params: { note: method } }
  expect(await send(JSON.stringify(harmless))).toBeUndefined()
})

it('takes no notice of commands that only read', async () => {
  const t = browser()
  const reading: Actor = { id: 'agent', acting: false }
  const session = t.sessionOf('T1')
  await t.agent.send('Runtime.evaluate', {}, session, undefined, reading)
  for (const method of [
    'Page.captureScreenshot',
    'WebMCP.enable',
    'DOM.getDocument',
    'Runtime.enable',
    'Runtime.addBinding',
    'Emulation.setDeviceMetricsOverride',
  ]) {
    await t.agent.send(method, {}, session)
  }
  await t.agent.send(
    'Input.dispatchMouseEvent',
    { type: 'mouseMoved' },
    session,
  )
  expect(await t.download('T1')).toEqual(BY_USER)
})

import { afterEach, describe, expect, it } from 'bun:test'
import type { BrowserSession } from '@roo/browser-core/core/session'
import {
  abandonChallengeHandoff,
  beginChallengeHandoff,
  markChallengeHandoffAnswered,
} from './challenge-handoff'
import { executeTool } from './framework'
import type { PageGate } from './page-gate'
import { run } from './run'

const MAIL = 'conversation:mail'
const other = { id: 'conversation:other', label: 'other chat' }

/** Auto and Manual, once the user has said yes to the script. */
const askingFirst: PageGate = {
  guards: () => false,
  admit: async () => undefined,
  admitCode: async () => undefined,
  admitShown: async () => ({ refused: [] }),
  admitFiles: async (files) => ({ files: [...files] }),
}

/** The user signs in on page 3; page 4 is the script's own. */
function setup() {
  const done: string[] = []
  const listeners: ((params: unknown) => void)[] = []
  const tagged: ((params: unknown, sessionId: string) => void)[] = []
  const info = (pageId: number, windowId: number) => ({
    pageId,
    tabId: 100 + pageId,
    targetId: `target-${pageId}`,
    windowId,
    url: `https://page-${pageId}.example/`,
    title: `Page ${pageId}`,
  })
  const pages = [info(3, 1), info(4, 1), info(5, 2)]
  const commandsOf = (pageId: number) => ({
    Runtime: {
      evaluate: async ({ wait }: { wait?: number } = {}) => {
        done.push(`evaluate ${pageId}`)
        if (wait) await Bun.sleep(wait)
        return { result: { value: `text of page ${pageId}` } }
      },
    },
    Network: {
      // The connection tells every listener of the events of all pages.
      on: (_event: string, handler: (params: unknown) => void) => {
        listeners.push(handler)
        return () => {}
      },
    },
    Target: {
      closeTarget: async ({ targetId }: { targetId: string }) => {
        done.push(`close ${targetId}`)
      },
    },
  })
  const cdp = async (method: string, params: unknown, sessionId?: string) => {
    done.push(`${method} ${sessionId ?? ''}`.trim())
    if (method === 'Target.attachToTarget') {
      const { targetId } = params as { targetId: string }
      return { sessionId: `own-${targetId}` }
    }
    return { sent: method }
  }
  const session = {
    protocol: {
      onSessionEvent: (
        _method: string,
        handler: (params: unknown, sessionId: string) => void,
      ) => {
        tagged.push(handler)
        return () => {}
      },
      rawSend: cdp,
    },
    pages: {
      list: async () => pages,
      getInfo: (id: number) => pages.find((page) => page.pageId === id),
      getInfoBySession: (sessionId: string) =>
        pages.find((page) => sessionId === `session-${page.pageId}`),
      getSession: async (pageId: number) => ({
        sessionId: `session-${pageId}`,
        session: commandsOf(pageId),
      }),
      newPage: async () => 6,
      close: async (pageId: number) => {
        done.push(`close page ${pageId}`)
      },
    },
    windows: {
      close: async (windowId: number) => {
        done.push(`close window ${windowId}`)
      },
    },
    observe: (pageId: number) => ({
      pages,
      snapshot: async () => ({ text: `snapshot of page ${pageId}` }),
    }),
    input: (pageId: number) => ({
      click: async () => {
        done.push(`click ${pageId}`)
      },
    }),
    cdp,
  } as unknown as BrowserSession
  const signIn = () =>
    beginChallengeHandoff(
      session,
      3,
      { provider: 'takeover' },
      Date.now(),
      MAIL,
    )
  const script = async (code: string, caller = other, pageGate?: PageGate) => {
    const ctx = { session, caller, pageGate }
    const result = await executeTool(run, { code }, ctx)
    return (result.content ?? [])
      .map((part) => ('text' in part ? part.text : ''))
      .join('\n')
  }
  const event = (pageId: number, params: unknown) => {
    for (const handler of listeners) handler(params)
    for (const handler of tagged) handler(params, `session-${pageId}`)
  }
  last = session
  return { done, script, signIn, session, event }
}

let last: BrowserSession | undefined
afterEach(() => {
  if (last) abandonChallengeHandoff(last, 3)
})

describe('a script while the user signs in on a page for another chat', () => {
  it('works in its own pages', async () => {
    const { done, script, signIn } = setup()
    signIn()
    expect(await script('return 1 + 1')).toContain('return: 2')
    const text = await script(`
      const listed = await browser.pages.list()
      const opened = await browser.pages.newPage('https://new.example/')
      await browser.input(4).click('e1')
      const { text } = await browser.observe(4).snapshot()
      const { session, sessionId } = await browser.pages.getSession(4)
      const { result } = await session.Runtime.evaluate({})
      const raw = await browser.cdp('Page.reload', {}, sessionId)
      const own = await browser.cdp('Target.attachToTarget', { targetId: 'target-4' })
      await browser.cdp('Page.reload', {}, own.sessionId)
      await browser.cdp('Browser.closeTab', { tabId: 104 })
      await browser.windows.close(2)
      await browser.pages.close(4)
      return [listed.length, opened, text, result.value, raw.sent].join('|')`)
    expect(text).toContain(
      'return: "3|6|snapshot of page 4|text of page 4|Page.reload"',
    )
    expect(done).toEqual([
      'click 4',
      'evaluate 4',
      'Page.reload session-4',
      'Target.attachToTarget',
      'Page.reload own-target-4',
      'Browser.closeTab',
      'close window 2',
      'close page 4',
    ])
  })

  const reaching = {
    'a click': `browser.input(3).click('e1')`,
    'a snapshot': 'browser.observe(3).snapshot()',
    'its session': 'browser.pages.getSession(3)',
    'closing it': 'browser.pages.close(3)',
    'closing its window': 'browser.windows.close(1)',
    'a raw command to it': `browser.cdp('Runtime.evaluate', {}, 'session-3')`,
    'attaching to it': `browser.cdp('Target.attachToTarget', { targetId: 'target-3' })`,
    'closing its tab': `browser.cdp('Browser.closeTab', { tabId: 103 })`,
    'closing its target from another page': `browser.pages.getSession(4).then((own) => own.session.Target.closeTarget({ targetId: 'target-3' }))`,
    'a session nobody knows': `browser.cdp('Runtime.evaluate', {}, 'elsewhere')`,
    'closing the browser': `browser.cdp('Browser.close')`,
    'the connection itself': `browser.protocol.rawSend('Page.reload', {}, 'session-3')`,
  }
  for (const [what, code] of Object.entries(reaching)) {
    it(`refuses ${what}, and goes on`, async () => {
      const { done, script, signIn } = setup()
      signIn()
      const text = await script(`
        let said = 'nothing'
        try { await ${code} } catch (error) { said = error.message }
        await browser.input(4).click('e1')
        return said`)
      expect(text).toContain('working on page 3 right now for another chat')
      expect(text).toContain('go on in your own pages')
      expect(text).not.toContain('ask_user_wait')
      expect(done).toEqual(['click 4'])
    })

    // There the fake page 4 would first have to tell which files it shows.
    if (code.includes('getSession(4)')) continue
    it(`refuses ${what} in Auto and Manual too`, async () => {
      const { done, script, signIn } = setup()
      signIn()
      const text = await script(
        `try { await ${code} } catch (error) { return error.message }`,
        other,
        askingFirst,
      )
      expect(text).toContain('working on page 3 right now for another chat')
      expect(done).toEqual([])
    })
  }

  it('refuses what the script got hold of before the sign-in began', async () => {
    const { done, script, signIn, session } = setup()
    Object.assign(session.pages, { newPage: async () => signIn().pageId })
    const text = await script(`
      const input = browser.input(3)
      const { session } = await browser.pages.getSession(3)
      const evaluate = session.Runtime.evaluate
      const { protocol } = browser
      const own = await browser.cdp('Target.attachToTarget', { targetId: 'target-3' })
      await browser.pages.newPage('begins the sign-in')
      const said = []
      for (const call of [
        () => input.click('e1'),
        () => evaluate({}),
        () => protocol.rawSend('Page.reload', {}, 'session-3'),
        () => browser.cdp('Page.reload', {}, own.sessionId),
      ]) {
        try { await call(); said.push('done') } catch (error) {
          said.push(error.message.includes('page 3') ? 'refused' : error.message)
        }
      }
      return said.join('|')`)
    expect(text).toContain('return: "refused|refused|refused|refused"')
    expect(done).toEqual(['Target.attachToTarget'])
  })

  it('keeps back what a call reads while the sign-in begins', async () => {
    const { script, signIn } = setup()
    const running = script(`
      const { session } = await browser.pages.getSession(3)
      const { result } = await session.Runtime.evaluate({ wait: 150 })
      return result.value`)
    await Bun.sleep(80)
    signIn()
    const text = await running
    expect(text).toContain('working on page 3')
    expect(text).not.toContain('text of page 3')
  })

  it('hears its own pages but not that one', async () => {
    const { script, signIn, event } = setup()
    const running = script(`
      const { session } = await browser.pages.getSession(4)
      const heard = []
      session.Network.on('requestWillBeSent', ({ data }) => heard.push(data))
      await new Promise((resolve) => setTimeout(resolve, 200))
      return heard.join('|')`)
    await Bun.sleep(100)
    event(3, { data: 'before' })
    signIn()
    event(3, { data: 'password' })
    event(4, { data: 'own' })
    expect(await running).toContain('return: "before|own"')
  })

  it('is free again once the user has answered', async () => {
    const { script, signIn, session } = setup()
    signIn()
    markChallengeHandoffAnswered(session, 3)
    expect(
      await script('return (await browser.observe(3).snapshot()).text'),
    ).toContain('snapshot of page 3')
  })

  it('tells the chat that asked to wait for the answer', async () => {
    const { script, signIn } = setup()
    signIn()
    const text = await script('await browser.observe(3).snapshot()', {
      id: MAIL,
      label: 'mail chat',
    })
    expect(text).toContain('ask_user_wait')
    expect(text).not.toContain('for another chat')
  })
})

/**
 * Several agents using one browser at once: each tool that touches shared,
 * browser-wide state must keep every agent to its own tabs and its own
 * results. Callers here are distinct conversation identities, exactly as the
 * server passes them to executeTool.
 */

import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  setSystemTime,
} from 'bun:test'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  type TabCaller,
  tabOwnershipOf,
} from '@roo/browser-core/core/tab-ownership'
import { act } from './act'
import { clipboard } from './clipboard'
import { computer } from './computer'
import { dialog } from './dialog'
import { download } from './download'
import { downloads } from './downloads'
import { downloadsFromPage, downloadsOf } from './downloads-tracker'
import { executeTool, type ToolResult } from './framework'
import {
  createMultiAgentBrowser,
  type MultiAgentBrowser,
} from './multi-agent-browser.test-support'
import { point } from './point'
import { popups } from './popups'
import { clearSitePermissions, site_permissions } from './site-permissions'
import { tab_groups } from './tab-groups'
import { tabs } from './tabs'
import { windows } from './windows'

const agent = (name: string, extra: Partial<TabCaller> = {}): TabCaller => ({
  id: `conversation:${name}`,
  label: `run ${name}`,
  ...extra,
})

const text = (result: ToolResult) =>
  result.content
    .map((item) => (item.type === 'text' ? item.text : ''))
    .join('\n')

async function openOwn(
  browser: MultiAgentBrowser,
  caller: TabCaller,
  url: string,
): Promise<number> {
  const result = await executeTool(
    tabs,
    { action: 'new', url },
    { session: browser.session, caller },
  )
  expect(result.isError).toBeFalsy()
  return (result.structuredContent as { page: number }).page
}

let rooDir: string
let previousRooDir: string | undefined

beforeEach(() => {
  rooDir = mkdtempSync(join(tmpdir(), 'roo-multi-agent-test-'))
  previousRooDir = process.env.ROO_DIR
  process.env.ROO_DIR = rooDir
})

afterEach(() => {
  if (previousRooDir === undefined) delete process.env.ROO_DIR
  else process.env.ROO_DIR = previousRooDir
  rmSync(rooDir, { recursive: true, force: true })
})

describe('downloads with several agents', () => {
  it("hands each agent only its own downloads, and the user's to anyone", async () => {
    const browser = createMultiAgentBrowser()
    const a = agent('a')
    const b = agent('b')
    const pageA = await openOwn(browser, a, 'https://a.example')
    const pageB = await openOwn(browser, b, 'https://b.example')
    const userPage = browser.openUserTab('https://user.example')
    const ctxA = { session: browser.session, caller: a }
    const ctxB = { session: browser.session, caller: b }
    // Enables download events (one tracker per connection, not per call).
    await executeTool(downloads, { action: 'list' }, ctxA)

    const guidB = browser.startDownload(pageB, 'b-report.csv')
    const guidA = browser.startDownload(pageA, 'a-report.csv')
    const guidUser = browser.startDownload(userPage, 'user.pdf')

    // B's download began first, but A's plain wait never collects it.
    const waitA = await executeTool(downloads, { action: 'wait' }, ctxA)
    expect(text(waitA)).toContain('a-report.csv')
    const listA = text(await executeTool(downloads, { action: 'list' }, ctxA))
    expect(listA).not.toContain('b-report.csv')
    expect(listA).toContain('user.pdf')
    const stolen = await executeTool(
      downloads,
      { action: 'wait', guid: guidB },
      ctxA,
    )
    expect(stolen.isError).toBe(true)

    const waitB = await executeTool(downloads, { action: 'wait' }, ctxB)
    expect(text(waitB)).toContain('b-report.csv')
    // "Collected" is per agent: A collecting the user's file does not hide
    // it from B.
    const userA = await executeTool(downloads, { action: 'wait' }, ctxA)
    expect(text(userA)).toContain(guidUser)
    const userB = await executeTool(downloads, { action: 'wait' }, ctxB)
    expect(text(userB)).toContain(guidUser)
    expect(guidA).not.toBe(guidB)
  })

  it('saves each concurrent download click into its own folder', async () => {
    const browser = createMultiAgentBrowser()
    const callers = Array.from({ length: 6 }, (_, i) => agent(`dl${i}`))
    const pages = await Promise.all(
      callers.map((caller, i) =>
        openOwn(browser, caller, `https://site${i}.example`),
      ),
    )
    const results = await Promise.all(
      callers.map((caller, i) =>
        executeTool(
          download,
          { page: pages[i], ref: `download:file-${i}.pdf` },
          { session: browser.session, caller },
        ),
      ),
    )
    results.forEach((result, i) => {
      expect(result.isError).toBeFalsy()
      const path = (result.structuredContent as { path: string }).path
      expect(path.endsWith(`/file-${i}.pdf`)).toBe(true)
      // The file is where the browser actually saved it: no other call's
      // folder swap moved it.
      const saved = browser.savedDownloads.find((d) => d.filePath === path)
      expect(saved?.pageId).toBe(pages[i])
    })
    const folders = results.map((r) =>
      (r.structuredContent as { path: string }).path.replace(/\/[^/]+$/, ''),
    )
    expect(new Set(folders).size).toBe(callers.length)
    expect(browser.downloadBehavior.at(-1)?.behavior).toBe('default')
  })

  describe('while `download` waits for its file', () => {
    /** Starts `download` in an agent's own tab, and other work meanwhile. */
    async function during(
      work: (browser: MultiAgentBrowser, own: number) => Promise<string>,
    ) {
      const browser = createMultiAgentBrowser()
      const userFolder = join(rooDir, 'user-downloads')
      mkdirSync(userFolder)
      browser.userFolder = userFolder
      // An earlier download shows which folder the user has set.
      const earlier = browser.openUserTab('https://user.example')
      const first = browser.startDownload(earlier, 'earlier.pdf')
      const tracker = downloadsOf(browser.session)
      if (!tracker) throw new Error('no tracker')
      // Its events only count once the tracker listens.
      if (!tracker.get(first)) browser.startDownload(earlier, 'earlier.pdf')
      await Bun.sleep(10)
      rmSync(join(userFolder, 'earlier.pdf'))
      const caller = agent('dl')
      const page = await openOwn(browser, caller, 'https://mine.example')
      const running = executeTool(
        download,
        { page, ref: 'slow-download:mine.pdf' },
        { session: browser.session, caller },
      )
      await Bun.sleep(20)
      const guid = await work(browser, page)
      const result = await running
      expect(result.isError).toBeFalsy()
      const { path } = result.structuredContent as { path: string }
      const other = await tracker.waitForFinish(guid)
      return { path, other, userFolder }
    }

    it("saves another chat's click download where it belongs", async () => {
      const { path, other, userFolder } = await during(async (browser) => {
        const page = await openOwn(
          browser,
          agent('clicker'),
          'https://other.example',
        )
        return browser.startDownload(page, 'theirs.pdf')
      })
      expect(path).toEndWith('/mine.pdf')
      expect(other.filePath).toBe(join(userFolder, 'theirs.pdf'))
      expect(existsSync(join(userFolder, 'theirs.pdf'))).toBe(true)
      expect(readdirSync(userFolder)).toEqual(['theirs.pdf'])
    })

    it("saves the user's own download where it belongs, and replaces nothing", async () => {
      const { path, other, userFolder } = await during(async (browser) => {
        writeFileSync(
          join(browser.userFolder ?? '', 'holiday.pdf'),
          'the older one',
        )
        const page = browser.openUserTab('https://user.example')
        return browser.startDownload(page, 'holiday.pdf')
      })
      expect(path).toEndWith('/mine.pdf')
      expect(readFileSync(join(userFolder, 'holiday.pdf'), 'utf8')).toBe(
        'the older one',
      )
      expect(other.filePath).toBe(join(userFolder, 'holiday (1).pdf'))
      expect(readdirSync(userFolder).sort()).toEqual([
        'holiday (1).pdf',
        'holiday.pdf',
      ])
    })

    it('never hands over a file that a frame in another tab started', async () => {
      const { path, other, userFolder } = await during(async (browser) => {
        const page = browser.openUserTab('https://user.example')
        return browser.startDownload(page, 'framed.pdf', { frameId: 'inner' })
      })
      expect(path).toEndWith('/mine.pdf')
      expect(other.filePath).toBe(join(userFolder, 'framed.pdf'))
    })

    it('takes the first file of its own page and leaves a second one alone', async () => {
      const { path, other, userFolder } = await during(async (browser, own) => {
        const names = () =>
          downloadsOf(browser.session)
            ?.list()
            .map((record) => record.suggestedFilename)
        while (!names()?.includes('mine.pdf')) await Bun.sleep(1)
        return browser.startDownload(own, 'second.pdf')
      })
      expect(path).toEndWith('/mine.pdf')
      expect(other.filePath).toBe(join(userFolder, 'second.pdf'))
    })
  })

  it("reports only the acting page's downloads after an action", () => {
    const browser = createMultiAgentBrowser()
    const tracker = downloadsOf(browser.session)
    if (!tracker) throw new Error('no tracker')
    const mine = browser.openUserTab('https://mine.example')
    const other = browser.openUserTab('https://other.example')
    const cursor = tracker.cursor()
    browser.startDownload(other, 'other.zip')
    browser.startDownload(mine, 'mine.zip')
    const reported = tracker.since(
      cursor,
      downloadsFromPage(browser.session, tracker, mine),
    )
    expect(reported.map((r) => r.suggestedFilename)).toEqual(['mine.zip'])
  })
})

describe('clipboard with several agents', () => {
  it("never pastes one agent's text into another agent's page", async () => {
    const browser = createMultiAgentBrowser()
    const callers = Array.from({ length: 8 }, (_, i) => agent(`clip${i}`))
    const pages = await Promise.all(
      callers.map((caller, i) =>
        openOwn(browser, caller, `https://editor${i}.example`),
      ),
    )
    const results = await Promise.all(
      callers.map((caller, i) =>
        executeTool(
          clipboard,
          { page: pages[i], action: 'paste', text: `secret-${i}` },
          { session: browser.session, caller },
        ),
      ),
    )
    for (const [i, result] of results.entries()) {
      expect(result.isError).toBeFalsy()
      expect(browser.fieldText.get(pages[i] as number)).toBe(`secret-${i}`)
    }
  })
})

describe('the current page with several agents', () => {
  it("answers tabs active with each agent's own page, not the front tab", async () => {
    const browser = createMultiAgentBrowser()
    const sidePanelTab = browser.openUserTab('https://panel.example')
    const panelTabId = browser.tabs.get(sidePanelTab)?.tabId
    const panelRun = agent('panel', { contextTabId: panelTabId })
    const newTabRun = agent('newtab')
    const own = await openOwn(browser, newTabRun, 'https://work.example')
    // The user is looking at something else entirely.
    const elsewhere = browser.openUserTab('https://elsewhere.example')
    await browser.session.pages.activate(elsewhere)

    const panel = await executeTool(
      tabs,
      { action: 'active' },
      { session: browser.session, caller: panelRun },
    )
    expect(panel.structuredContent).toMatchObject({
      page: { pageId: sidePanelTab },
      source: 'task',
    })
    const background = await executeTool(
      tabs,
      { action: 'active' },
      { session: browser.session, caller: newTabRun },
    )
    expect(background.structuredContent).toMatchObject({
      page: { pageId: own },
      source: 'recent',
    })
    // Without an identity (in-process helpers) it is still the front tab.
    const plain = await executeTool(
      tabs,
      { action: 'active' },
      { session: browser.session },
    )
    expect(plain.structuredContent).toMatchObject({
      page: { pageId: elsewhere },
    })
  })

  it('answers tabs active with its own open page after its newest tab was closed elsewhere', async () => {
    const browser = createMultiAgentBrowser()
    const bank = browser.openUserTab('https://bank.example')
    const run = agent('worker')
    const work = await openOwn(browser, run, 'https://work.example')
    await Bun.sleep(2)
    const article = await openOwn(browser, run, 'https://article.example')
    // A read in a hidden tab closes it without forgetting its claim.
    await browser.session.pages.close(article)
    await browser.session.pages.activate(bank)
    const active = await executeTool(
      tabs,
      { action: 'active' },
      { session: browser.session, caller: run },
    )
    expect(active.structuredContent).toMatchObject({
      page: { pageId: work },
      source: 'recent',
    })
  })
})

describe("tools that cannot drive another agent's tab through `page`", () => {
  it("refuses point on another agent's tab without raising it", async () => {
    const browser = createMultiAgentBrowser()
    const owner = agent('owner')
    const page = await openOwn(browser, owner, 'https://owned.example')
    const result = await executeTool(
      point,
      { page, action: 'ask', prompt: 'click it' },
      { session: browser.session, caller: agent('intruder') },
    )
    expect(result.isError).toBe(true)
    expect(text(result)).toContain('another agent')
    expect(browser.activations).toEqual([])
  })

  it("refuses closing a window that holds another agent's tab", async () => {
    const browser = createMultiAgentBrowser()
    const owner = agent('owner')
    await executeTool(
      tabs,
      { action: 'new', url: 'https://w2.example' },
      { session: browser.session, caller: owner, defaultWindowId: 2 },
    )
    const refused = await executeTool(
      windows,
      { action: 'close', windowId: 2 },
      { session: browser.session, caller: agent('intruder') },
    )
    expect(refused.isError).toBe(true)
    expect(browser.closedWindows).toEqual([])
    const allowed = await executeTool(
      windows,
      { action: 'close', windowId: 2 },
      { session: browser.session, caller: owner },
    )
    expect(allowed.isError).toBeFalsy()
    expect(browser.closedWindows).toEqual([2])
  })

  describe('closing a window or group', () => {
    /** Window 2 and a group, each with a tab of agent a and `url` in it. */
    async function mixed(url: string) {
      const browser = createMultiAgentBrowser()
      const a = agent('a')
      const ctx = { session: browser.session, caller: a, defaultWindowId: 2 }
      await executeTool(tabs, { action: 'new', url: 'https://a.example' }, ctx)
      const inWindow = browser.openUserTab(url, 2)
      const own = await openOwn(browser, a, 'https://a.example/2')
      const inGroup = browser.openUserTab(url)
      const tabId = (page: number) => browser.tabs.get(page)?.tabId as number
      const { group } = (await browser.session.cdp('Browser.createTabGroup', {
        tabIds: [tabId(own), tabId(inGroup)],
      })) as { group: { groupId: string } }
      return {
        browser,
        inWindow,
        inGroup,
        approve: () =>
          tabOwnershipOf(browser.session).grantClose(
            [tabId(inWindow), tabId(inGroup)],
            a.id,
          ),
        hasGrant: (id: number) =>
          tabOwnershipOf(browser.session).takeCloseGrant(id, a),
        tabId,
        closeWindow: () =>
          executeTool(windows, { action: 'close', windowId: 2 }, ctx),
        closeGroup: () =>
          executeTool(
            tab_groups,
            { action: 'close', groupId: group.groupId },
            ctx,
          ),
      }
    }

    it("closes the user's tabs in it only once they approved", async () => {
      const m = await mixed('https://mail.example')
      const before = m.browser.tabs.size
      for (const [refused, page] of [
        [await m.closeWindow(), m.inWindow],
        [await m.closeGroup(), m.inGroup],
      ] as const) {
        expect(refused.isError).toBe(true)
        expect(text(refused)).toContain(`the user's own page(s) ${page}.`)
        expect(text(refused)).toContain('close_pages')
      }
      expect(m.browser.tabs.size).toBe(before)
      m.approve()
      const ids = [m.tabId(m.inWindow), m.tabId(m.inGroup)]
      expect((await m.closeWindow()).isError).toBeFalsy()
      expect((await m.closeGroup()).isError).toBeFalsy()
      expect(m.browser.tabs.size).toBe(0)
      // The approval was for one close.
      expect(ids.map(m.hasGrant)).toEqual([false, false])
    })

    it('leaves it open when it holds a tab that tabs list leaves out', async () => {
      const m = await mixed('chrome-extension://abc/notes.html')
      const before = m.browser.tabs.size
      for (const refused of [await m.closeWindow(), await m.closeGroup()]) {
        expect(refused.isError).toBe(true)
        expect(text(refused)).toContain('1 tab(s) that are not in tabs list')
      }
      expect(m.browser.tabs.size).toBe(before)
    })

    it("closes the agent's own, popups its clicks opened included", async () => {
      const browser = createMultiAgentBrowser()
      const ctx = { session: browser.session, caller: agent('a') }
      const created = await executeTool(windows, { action: 'create' }, ctx)
      const { windowId } = (
        created.structuredContent as { window: { windowId: number } }
      ).window
      const page = [...browser.tabs.keys()][0] as number
      const listed = text(await executeTool(tabs, { action: 'list' }, ctx))
      expect(listed).toContain('[owner: yours]')
      await executeTool(
        act,
        { page, kind: 'click', ref: 'popup:https://a.example', diff: 'none' },
        ctx,
      )
      expect(browser.tabs.size).toBe(2)
      const closed = await executeTool(
        windows,
        { action: 'close', windowId },
        ctx,
      )
      expect(closed.isError).toBeFalsy()
      expect(browser.tabs.size).toBe(0)
    })

    it('takes only the new tab of a window it created', async () => {
      const browser = createMultiAgentBrowser()
      const ctx = { session: browser.session, caller: agent('a') }
      // The browser brings the user's last session back into the new window.
      const restored = browser.openUserTab('https://mail.example', 99)
      await executeTool(windows, { action: 'create' }, ctx)
      const listed = text(await executeTool(tabs, { action: 'list' }, ctx))
      expect(listed).toMatch(new RegExp(`\\[${restored}\\] .*owner: user`))
      const refused = await executeTool(
        windows,
        { action: 'close', windowId: 99 },
        ctx,
      )
      expect(refused.isError).toBe(true)
      expect(browser.tabs.has(restored)).toBe(true)
    })
  })

  it("refuses grouping or closing another agent's tabs", async () => {
    const browser = createMultiAgentBrowser()
    const owner = agent('owner')
    const intruder = agent('intruder')
    const page = await openOwn(browser, owner, 'https://grouped.example')
    const own = await openOwn(browser, intruder, 'https://mine.example')
    const grouped = await executeTool(
      tab_groups,
      { action: 'create', pages: [page], title: 'owner work' },
      { session: browser.session, caller: owner },
    )
    const groupId = (
      grouped.structuredContent as { group: { groupId: string } }
    ).group.groupId

    const close = await executeTool(
      tab_groups,
      { action: 'close', groupId },
      { session: browser.session, caller: intruder },
    )
    expect(close.isError).toBe(true)
    expect(browser.tabs.has(page)).toBe(true)
    const steal = await executeTool(
      tab_groups,
      { action: 'create', pages: [own, page] },
      { session: browser.session, caller: intruder },
    )
    expect(steal.isError).toBe(true)
    const join = await executeTool(
      tab_groups,
      { action: 'create', groupId, pages: [own] },
      { session: browser.session, caller: intruder },
    )
    expect(join.isError).toBe(true)
    const listed = await executeTool(
      tab_groups,
      { action: 'list' },
      { session: browser.session, caller: intruder },
    )
    expect(listed.isError).toBeFalsy()
  })
})

describe('dialogs and popups with several agents', () => {
  it("lists only the caller's and the user's dialogs", async () => {
    const browser = createMultiAgentBrowser()
    const a = agent('a')
    const b = agent('b')
    const pageA = await openOwn(browser, a, 'https://a.example')
    const pageB = await openOwn(browser, b, 'https://b.example')
    const userPage = browser.openUserTab('https://user.example')
    browser.openDialog(pageA, 'Delete A?')
    browser.openDialog(pageB, 'Delete B?')
    browser.openDialog(userPage, 'Leave site?')

    const listed = await executeTool(
      dialog,
      { action: 'list' },
      { session: browser.session, caller: a },
    )
    const pagesSeen = (
      listed.structuredContent as { dialogs: Array<{ page: number }> }
    ).dialogs.map((d) => d.page)
    expect(pagesSeen.sort()).toEqual([pageA, userPage].sort())
    const answer = await executeTool(
      dialog,
      { action: 'accept', page: pageB },
      { session: browser.session, caller: a },
    )
    expect(answer.isError).toBe(true)
  })

  it("lists only popups of the caller's own tabs", async () => {
    const browser = createMultiAgentBrowser()
    const a = agent('a')
    const b = agent('b')
    const pageA = await openOwn(browser, a, 'https://a.example')
    const pageB = await openOwn(browser, b, 'https://b.example')
    const popupA = browser.openPopup(pageA, 'https://a.example/popup')
    browser.openPopup(pageB, 'https://b.example/popup')
    const listed = await executeTool(
      popups,
      { action: 'list' },
      { session: browser.session, caller: a },
    )
    expect((listed.structuredContent as { popups: unknown[] }).popups).toEqual([
      { page: popupA, url: 'https://a.example/popup', opener: pageA },
    ])
  })
})

describe('tabs that open from a tab an agent works in', () => {
  const click = async (
    browser: MultiAgentBrowser,
    caller: TabCaller,
    page: number,
    ref: string,
  ) => {
    const result = await executeTool(
      act,
      { page, kind: 'click', ref, diff: 'none' },
      { session: browser.session, caller },
    )
    expect(result.isError).toBeFalsy()
    return Math.max(...browser.tabs.keys())
  }
  const ownerOf = async (
    browser: MultiAgentBrowser,
    caller: TabCaller,
    page: number,
  ) => {
    const listed = await executeTool(
      tabs,
      { action: 'list' },
      { session: browser.session, caller },
    )
    const line = text(listed)
      .split('\n')
      .find((entry) => entry.startsWith(`[${page}]`))
    return line?.match(/\[owner: (.*)\]$/)?.[1]
  }
  const close = (browser: MultiAgentBrowser, caller: TabCaller, page: number) =>
    executeTool(
      tabs,
      { action: 'close', page },
      { session: browser.session, caller },
    )

  afterEach(() => {
    setSystemTime()
  })

  it("stay the agent's when its click opened them, also once the opener is gone", async () => {
    const browser = createMultiAgentBrowser()
    const a = agent('a')
    const page = await openOwn(browser, a, 'https://a.example')
    const listed = await click(browser, a, page, 'popup:https://a.example/1')
    const unlisted = await click(browser, a, page, 'popup:https://a.example/2')
    expect(await ownerOf(browser, a, listed)).toBe('yours')
    expect(await ownerOf(browser, agent('b'), listed)).toContain('another')
    expect((await close(browser, a, page)).isError).toBeFalsy()
    for (const left of [listed, unlisted]) {
      expect((await close(browser, a, left)).isError).toBeFalsy()
    }
  })

  it("are the agent's when its click in a handed-over tab opened them", async () => {
    const browser = createMultiAgentBrowser()
    const mail = browser.openUserTab('https://mail.example')
    const tabId = browser.tabs.get(mail)?.tabId as number
    const a = agent('a', { grantedTabIds: [tabId] })
    const popup = await click(browser, a, mail, 'popup:https://mail.example/1')
    expect(await ownerOf(browser, a, popup)).toBe('yours')
  })

  it("are the user's when the user opened them from a handed-over tab", async () => {
    const browser = createMultiAgentBrowser()
    const mail = browser.openUserTab('https://mail.example')
    const tabId = browser.tabs.get(mail)?.tabId as number
    // This turn hands the tab over; the next one only finds it claimed.
    await click(browser, agent('a', { grantedTabIds: [tabId] }), mail, 'e1')
    const a = agent('a')
    await click(browser, a, mail, 'e2')
    const link = browser.openPopup(mail, 'https://news.example')

    expect(await ownerOf(browser, a, link)).toBe('user')
    for (const refused of [
      await close(browser, a, link),
      await executeTool(
        popups,
        { action: 'close', page: link },
        { session: browser.session, caller: a },
      ),
      await executeTool(
        act,
        { page: link, kind: 'click', ref: 'e1' },
        { session: browser.session, caller: a },
      ),
    ]) {
      expect(refused.isError).toBe(true)
      expect(text(refused)).toContain("user's own tab")
    }
    await close(browser, a, mail)
    expect(await ownerOf(browser, a, link)).toBe('user')
    expect(browser.tabs.has(link)).toBe(true)
  })

  it("are the user's when a call only waits on after its click", async () => {
    const browser = createMultiAgentBrowser()
    const mail = browser.openUserTab('https://mail.example')
    const tabId = browser.tabs.get(mail)?.tabId as number
    const a = agent('a', { grantedTabIds: [tabId] })
    // The download takes a minute; the user reads on in the tab meanwhile.
    let link = 0
    browser.session.protocol.Browser.on('downloadWillBegin', () => {
      setSystemTime(Date.now() + 60_000)
      link = browser.openPopup(mail, 'https://news.example')
    })
    const saved = await executeTool(
      download,
      { page: mail, ref: 'download:invoice.pdf' },
      { session: browser.session, caller: a },
    )
    expect(saved.isError).toBeFalsy()
    expect(await ownerOf(browser, a, link)).toBe('user')
    expect((await close(browser, a, link)).isError).toBe(true)
    expect(browser.tabs.has(link)).toBe(true)
  })

  it("are the user's when the agent only watches the handed-over tab", async () => {
    const browser = createMultiAgentBrowser()
    const mail = browser.openUserTab('https://mail.example')
    const tabId = browser.tabs.get(mail)?.tabId as number
    const a = agent('a', { grantedTabIds: [tabId] })
    const watching = executeTool(
      computer,
      { page: mail, action: 'wait', duration: 0.05 },
      { session: browser.session, caller: a },
    )
    await new Promise((resolve) => setTimeout(resolve, 20))
    const link = browser.openPopup(mail, 'https://news.example')
    expect((await watching).isError).toBeFalsy()
    expect(await ownerOf(browser, a, link)).toBe('user')
  })

  it("are the user's when nothing the agent did can have opened them", async () => {
    const browser = createMultiAgentBrowser()
    const a = agent('a')
    const untouched = await openOwn(browser, a, 'https://a.example')
    const early = browser.openPopup(untouched, 'https://a.example/1')
    expect(await ownerOf(browser, a, early)).toBe('user')
    await click(browser, a, untouched, 'e1')
    setSystemTime(Date.now() + 60_000)
    const later = browser.openPopup(untouched, 'https://a.example/2')
    expect(await ownerOf(browser, a, later)).toBe('user')
  })

  it("are the agent's when its own tab opens them just after its click", async () => {
    const browser = createMultiAgentBrowser()
    const a = agent('a')
    const page = await openOwn(browser, a, 'https://shop.example')
    await click(browser, a, page, 'e1')
    const checkout = browser.openPopup(page, 'https://pay.example')
    // Even when the agent goes on in the first tab before it looks.
    setSystemTime(Date.now() + 60_000)
    await click(browser, a, page, 'e2')
    expect((await close(browser, a, page)).isError).toBeFalsy()
    expect(await ownerOf(browser, a, checkout)).toBe('yours')
  })
})

describe('site permissions with several agents', () => {
  it("resets only the caller's overrides while another agent has some", async () => {
    const browser = createMultiAgentBrowser()
    const a = agent('a')
    const b = agent('b')
    const grant = (caller: TabCaller, origin: string) =>
      executeTool(
        site_permissions,
        { action: 'set', origin, permission: 'camera', setting: 'grant' },
        { session: browser.session, caller },
      )
    await grant(a, 'https://meet-a.example')
    await grant(b, 'https://meet-b.example')

    const reset = await executeTool(
      site_permissions,
      { action: 'reset' },
      { session: browser.session, caller: a },
    )
    expect(reset.isError).toBeFalsy()
    // Everything is cleared (never set to "prompt", which would hide the
    // user's own choice for the site), then b's override is set again.
    const bGrant = {
      op: 'set',
      permission: { name: 'camera' },
      setting: 'granted',
      origin: 'https://meet-b.example',
    }
    expect(browser.permissionCalls.slice(2)).toEqual([{ op: 'reset' }, bGrant])
    // Once nobody else holds overrides, reset clears everything as before.
    await executeTool(
      site_permissions,
      { action: 'reset' },
      { session: browser.session, caller: b },
    )
    expect(browser.permissionCalls.at(-1)).toEqual({ op: 'reset' })
  })
  it("takes one override back without hiding the user's own choice", async () => {
    const browser = createMultiAgentBrowser()
    const set = (caller: TabCaller, setting: string) =>
      executeTool(
        site_permissions,
        {
          action: 'set',
          origin: 'https://meet.example',
          permission: 'camera',
          setting,
        },
        { session: browser.session, caller },
      )
    await set(agent('b'), 'grant')
    await set(agent('a'), 'deny')
    // a's deny goes, and b's grant for the same site applies again.
    const back = await set(agent('a'), 'prompt')
    expect(text(back)).toContain("another agent's still applies (granted)")
    expect(browser.permissionCalls.slice(2)).toEqual([
      { op: 'reset' },
      {
        op: 'set',
        permission: { name: 'camera' },
        setting: 'granted',
        origin: 'https://meet.example',
      },
    ])
    await set(agent('b'), 'prompt')
    expect(browser.permissionCalls.at(-1)).toEqual({ op: 'reset' })
  })
  it('ends with the run that made them', async () => {
    const browser = createMultiAgentBrowser()
    const grant = (caller: TabCaller, origin: string) =>
      executeTool(
        site_permissions,
        { action: 'set', origin, permission: 'camera', setting: 'grant' },
        { session: browser.session, caller },
      )
    await grant(agent('a'), 'https://meet-a.example')
    await grant(agent('b'), 'https://meet-b.example')
    await clearSitePermissions(browser.session, agent('a').id)
    expect(browser.permissionCalls.slice(2)).toMatchObject([
      { op: 'reset' },
      { op: 'set', origin: 'https://meet-b.example' },
    ])
    await clearSitePermissions(browser.session, agent('a').id)
    expect(browser.permissionCalls).toHaveLength(4)
  })
  it('ends one that was still being set when the run was stopped', async () => {
    const browser = createMultiAgentBrowser()
    const { Browser } = (
      browser.session as unknown as {
        protocol: {
          Browser: { setPermission: (args: unknown) => Promise<unknown> }
        }
      }
    ).protocol
    const setNow = Browser.setPermission.bind(Browser)
    const started = Promise.withResolvers<void>()
    const goOn = Promise.withResolvers<void>()
    Browser.setPermission = async (args) => {
      started.resolve()
      await goOn.promise
      return setNow(args)
    }
    const setting = executeTool(
      site_permissions,
      {
        action: 'set',
        origin: 'https://meet.example',
        permission: 'camera',
        setting: 'grant',
      },
      { session: browser.session, caller: agent('a') },
    )
    await started.promise
    const cleared = clearSitePermissions(browser.session, agent('a').id)
    goOn.resolve()
    await Promise.all([setting, cleared])
    expect(browser.permissionCalls.map(({ op }) => op)).toEqual([
      'set',
      'reset',
    ])
  })
  it('does not bring back overrides from before a browser restart', async () => {
    const browser = createMultiAgentBrowser()
    let epoch = 0
    Object.assign(browser.session, { connectionEpoch: () => epoch })
    const call = (caller: TabCaller, args: Record<string, unknown>) =>
      executeTool(site_permissions, args, { session: browser.session, caller })
    const grant = {
      action: 'set',
      origin: 'https://meet.example',
      permission: 'camera',
      setting: 'grant',
    }
    await call(agent('a'), grant)
    epoch = 1
    await call(agent('b'), { ...grant, origin: 'https://other.example' })
    await call(agent('b'), { action: 'reset' })
    expect(browser.permissionCalls.slice(2)).toEqual([{ op: 'reset' }])
  })
})

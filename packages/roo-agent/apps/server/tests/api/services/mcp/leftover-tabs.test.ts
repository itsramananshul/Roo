/**
 * A tab a chat opened in an earlier turn does not stay "in use by another
 * agent" for hours because that chat is running again, but a tab its current
 * run works in, waits on or asks about is never taken from it. Runs, leases,
 * tools and the question broker are the production ones; only the browser and
 * the clock are fake. The same setup shows whose tab one is that opens from a
 * tab the user handed over.
 */

import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  setSystemTime,
} from 'bun:test'
import { mkdtempSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createBrowserOutputFileAccess } from '@roo/browser-mcp/output-file'
import { createMultiAgentBrowser } from '@roo/browser-mcp/tools/multi-agent-browser.test-support'
import type { UIMessageChunk } from 'ai'
import { ConversationRuns } from '../../../../src/api/services/conversation-runs'
import { BrowserMcpModule } from '../../../../src/api/services/mcp/browser-mcp-module'
import { playbookScope } from '../../../../src/lib/action-cache/action-cache-recorder'
import { dbActionCacheStore } from '../../../../src/lib/action-cache/action-cache-store'
import { askUserBroker } from '../../../../src/lib/ask-user/ask-user-broker'
import { closeDb, initializeDb } from '../../../../src/lib/db'
import { dbPlaybookStore } from '../../../../src/lib/playbooks/playbook-store'

type ToolCallResult = {
  content: Array<{ type: string; text?: string }>
  isError?: boolean
  structuredContent?: unknown
}

type RegisteredTools = {
  _registeredTools: Record<
    string,
    { handler: (args: Record<string, unknown>) => Promise<ToolCallResult> }
  >
}

const START = new Date('2026-01-01T08:00:00Z').getTime()
const MINUTE = 60_000

const textOf = (result: ToolCallResult) =>
  result.content.map((item) => item.text ?? '').join('\n')

beforeEach(() => {
  setSystemTime(START)
})
afterEach(() => {
  setSystemTime()
})

function setUp() {
  const browser = createMultiAgentBrowser()
  const runs = new ConversationRuns()
  const browserMcp = new BrowserMcpModule({
    version: 'test',
    browserSession: browser.session,
    conversationRuns: runs,
    tabGroups: { addCreatedPages: () => {} },
  })
  const streams = new Map<
    string,
    ReadableStreamDefaultController<UIMessageChunk>
  >()
  const chat = (conversationId: string, handedOver?: number) => {
    const lease = browserMcp.createLease({
      conversationId,
      readOnly: false,
      outputFileAccess: createBrowserOutputFileAccess(),
      browserContext:
        handedOver === undefined
          ? undefined
          : {
              activeTab: {
                id: browser.tabs.get(handedOver)?.tabId as number,
                pageId: handedOver,
              },
            },
    })
    const { _registeredTools } = browserMcp.createMcpServer({
      leaseToken: lease.token,
      includeStructuredContent: true,
    }) as unknown as RegisteredTools
    return {
      start: () =>
        runs.start({
          conversationId,
          messages: [],
          createStream: () =>
            new ReadableStream<UIMessageChunk>({
              start: (controller) => {
                streams.set(conversationId, controller)
              },
            }),
        }),
      stop: () => runs.stop(conversationId),
      emit: async (chunk: UIMessageChunk) => {
        streams.get(conversationId)?.enqueue(chunk)
        await new Promise((resolve) => setTimeout(resolve, 1))
      },
      call: (tool: string, args: Record<string, unknown>) =>
        _registeredTools[tool]?.handler(args) as Promise<ToolCallResult>,
    }
  }
  /** An outside MCP client, which has no chat and no run. */
  const client = () => {
    const { _registeredTools } = browserMcp.createMcpServer({
      includeStructuredContent: true,
    }) as unknown as RegisteredTools
    return (tool: string, args: Record<string, unknown>) =>
      _registeredTools[tool]?.handler({
        ...args,
        session: 'client-1',
      }) as Promise<ToolCallResult>
  }
  return { chat, client, browser }
}

/** Chat A opened a tab, its turn ended, and it runs again an hour later. */
async function leftoverTab() {
  const { chat } = setUp()
  const a = chat('a')
  await a.start()
  const opened = await a.call('tabs', {
    action: 'new',
    url: 'https://a.example',
  })
  const { page } = opened.structuredContent as { page: number }
  await a.stop()
  setSystemTime(START + 60 * MINUTE)
  await a.start()
  const b = chat('b', page)
  await b.start()
  return {
    a,
    page,
    listedForB: async () => textOf(await b.call('tabs', { action: 'list' })),
    /** Chat B is started on A's tab and acts in it. */
    takeAsB: () => b.call('navigate', { page, url: 'https://b.example' }),
  }
}

describe("a tab from a chat's earlier turn", () => {
  it('is free for the chat the user starts on it', async () => {
    const { listedForB, takeAsB } = await leftoverTab()
    expect(await listedForB()).toContain('[owner: user]')
    expect((await takeAsB()).isError).toBeFalsy()
  })

  it('stays with its chat once that uses it again', async () => {
    const { a, page, listedForB, takeAsB } = await leftoverTab()
    expect((await a.call('snapshot', { page })).isError).toBeFalsy()
    setSystemTime(START + 240 * MINUTE)
    expect(await listedForB()).toContain('in use by another agent')
    expect(textOf(await takeAsB())).toContain('in use by another agent')
    expect(
      (await a.call('navigate', { page, url: 'https://a.example/2' })).isError,
    ).toBeFalsy()
  })

  for (const [how, tool, args] of [
    [
      'clicks in it from a script',
      'run',
      (page: number) => ({ code: `await browser.input(${page}).click('e1')` }),
    ],
    [
      'navigates it from a script',
      'run',
      (page: number) => ({
        code: `await browser.nav(${page}).goto('https://a.example/2')`,
      }),
    ],
    [
      'reads it together with other tabs',
      'tabs_read',
      (page: number) => ({ pages: [page] }),
    ],
    [
      'puts it in a tab group',
      'tab_groups',
      (page: number) => ({ action: 'create', title: 'Trip', pages: [page] }),
    ],
  ] as const) {
    it(`stays with its chat once that ${how}`, async () => {
      const { a, page, listedForB, takeAsB } = await leftoverTab()
      expect((await a.call(tool, args(page))).isError).toBeFalsy()
      expect(await listedForB()).toContain('in use by another agent')
      setSystemTime(START + 240 * MINUTE)
      expect(await listedForB()).toContain('in use by another agent')
      expect(textOf(await takeAsB())).toContain('in use by another agent')
      expect(
        (await a.call('navigate', { page, url: 'https://a.example/3' }))
          .isError,
      ).toBeFalsy()
    })
  }

  it('stays free when a script of its chat only lists the tabs', async () => {
    const { a, listedForB } = await leftoverTab()
    await a.call('run', { code: 'return await browser.pages.list()' })
    expect(await listedForB()).toContain('[owner: user]')
  })

  it('stays with its chat while that waits for an answer', async () => {
    const { a, listedForB, takeAsB } = await leftoverTab()
    const asking = a.call('ask_user', { question: 'Which one?' })
    let card = askUserBroker.list('a')[0]
    for (let i = 0; !card && i < 100; i++) {
      await new Promise((resolve) => setTimeout(resolve, 1))
      card = askUserBroker.list('a')[0]
    }
    setSystemTime(START + 240 * MINUTE)
    expect(await listedForB()).toContain('in use by another agent')
    expect(textOf(await takeAsB())).toContain('in use by another agent')
    askUserBroker.answer(card?.id as string, { text: 'the first' })
    expect(textOf(await asking)).toContain('the first')
    expect(await listedForB()).toContain('[owner: user]')
  })

  it('stays with its chat while a question is open between two calls', async () => {
    const { listedForB } = await leftoverTab()
    const card = askUserBroker.register({
      conversationId: 'a',
      kind: 'question',
      question: 'Which one?',
    })
    expect(await listedForB()).toContain('in use by another agent')
    askUserBroker.answer(card.id, { text: 'the first' })
    expect(await listedForB()).toContain('[owner: user]')
  })

  it('stays with its chat while a long browser call runs', async () => {
    const { a, listedForB, takeAsB } = await leftoverTab()
    const running = a.call('run', {
      code: 'await new Promise((resolve) => setTimeout(resolve, 100))',
    })
    expect(await listedForB()).toContain('in use by another agent')
    expect((await takeAsB()).isError).toBe(true)
    await running
    expect(await listedForB()).toContain('[owner: user]')
  })

  it("stays with its chat while one of the agent's own commands runs", async () => {
    const { a, listedForB, takeAsB } = await leftoverTab()
    await a.emit({
      type: 'tool-input-available',
      toolCallId: 'build',
      toolName: 'Bash',
      input: { command: 'make' },
    })
    expect(await listedForB()).toContain('in use by another agent')
    expect((await takeAsB()).isError).toBe(true)
    await a.emit({
      type: 'tool-output-available',
      toolCallId: 'build',
      output: 'half',
      preliminary: true,
    })
    expect(await listedForB()).toContain('in use by another agent')
    await a.emit({
      type: 'tool-output-available',
      toolCallId: 'build',
      output: 'done',
    })
    expect(await listedForB()).toContain('[owner: user]')
  })
})

describe('a tab that opens from the tab the user handed over', () => {
  async function handedOver() {
    const { chat, browser } = setUp()
    const mail = browser.openUserTab('https://mail.example')
    const a = chat('a', mail)
    await a.start()
    const newest = () => Math.max(...browser.tabs.keys())
    return {
      a,
      browser,
      mail,
      newest,
      /** Whether the chat may work in the newest tab and close it. */
      expectNewestIsTheAgents: async (yes: boolean) => {
        const page = newest()
        expect(page).not.toBe(mail)
        for (const [tool, args] of [
          ['navigate', { page, url: 'https://a.example' }],
          ['tabs', { action: 'close', page }],
        ] as const) {
          const result = await a.call(tool, args)
          expect(result.isError ?? false).toBe(!yes)
          if (!yes) expect(textOf(result)).toContain("user's own")
        }
      },
    }
  }

  it("is the agent's when its script clicked the link", async () => {
    const { a, mail, expectNewestIsTheAgents } = await handedOver()
    await a.call('run', {
      code: `await browser.input(${mail}).click('popup:https://mail.example/1')`,
    })
    await expectNewestIsTheAgents(true)
  })

  it("is the agent's when its script clicked over raw CDP", async () => {
    const { a, browser, mail, expectNewestIsTheAgents } = await handedOver()
    Object.assign(browser.session, {
      cdpJsonForPage: async (page: number) => {
        browser.openPopup(page, 'https://mail.example/1')
      },
    })
    await a.call('run', {
      code: `await browser.cdpJsonForPage(${mail}, 'Input.dispatchMouseEvent', '{}')`,
    })
    await expectNewestIsTheAgents(true)
  })

  it("is the agent's when its click came late in a long call", async () => {
    const { a, browser, mail, expectNewestIsTheAgents } = await handedOver()
    // Another download holds this one up for a minute before its click.
    const { Browser } = browser.session.protocol
    const setDownloadBehavior = Browser.setDownloadBehavior.bind(Browser)
    let held = false
    Browser.setDownloadBehavior = async (params) => {
      if (!held) setSystemTime(Date.now() + MINUTE)
      held = true
      await setDownloadBehavior(params)
    }
    Browser.on('downloadWillBegin', () => {
      browser.openPopup(mail, 'https://mail.example/thanks')
    })
    await a.call('download', { page: mail, ref: 'download:invoice.pdf' })
    expect(held).toBe(true)
    await expectNewestIsTheAgents(true)
  })

  it("is the user's when a script only looks at the tab or waits", async () => {
    const { a, browser, mail, expectNewestIsTheAgents } = await handedOver()
    const observe = browser.session.observe.bind(browser.session)
    // The user opens a link while the script reads, long after its click.
    browser.session.observe = (page) => {
      setSystemTime(Date.now() + MINUTE)
      browser.openPopup(page, 'https://news.example')
      return observe(page)
    }
    const result = await a.call('run', {
      code: `await browser.input(${mail}).click('e1')
        return await browser.observe(${mail}).snapshot()`,
    })
    expect(result.isError).toBeFalsy()
    await expectNewestIsTheAgents(false)
  })
})

describe('a tab that a replayed step opens', () => {
  let dir: string

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'roo-replay-popup-'))
    initializeDb({ dbPath: join(dir, 'roo.sqlite') })
    const { id, steps } = await dbPlaybookStore.create({
      name: 'Report',
      kind: 'skill',
      steps: '1. Open the report',
    })
    const { scope, version } = playbookScope(id, steps)
    await dbActionCacheStore.replaceScope(scope, version, [
      { kind: 'press', key: 'Tab' },
      { kind: 'press', key: 'popup:https://mail.example/report' },
    ])
  })
  afterEach(async () => {
    closeDb()
    await rm(dir, { recursive: true, force: true })
  })

  type Call = (
    tool: string,
    args: Record<string, unknown>,
  ) => Promise<ToolCallResult>

  /** Replays the playbook in `page`, then works in the tab that opened. */
  async function expectReplayOpensOwnTab(
    call: Call,
    { tabs }: ReturnType<typeof createMultiAgentBrowser>,
    page: number,
  ) {
    const replayed = await call('playbook_replay', { page, name: 'Report' })
    expect(textOf(replayed)).toContain('All 2 cached steps done')
    const popup = Math.max(...tabs.keys())
    expect(popup).not.toBe(page)
    for (const [tool, args] of [
      ['navigate', { page: popup, url: 'https://mail.example/2' }],
      ['tabs', { action: 'close', page: popup }],
    ] as const) {
      const result = await call(tool, args)
      expect(result.isError ? textOf(result) : 'ok').toBe('ok')
    }
  }

  it("is the agent's in the tab the user handed over", async () => {
    const { chat, browser } = setUp()
    const mail = browser.openUserTab('https://mail.example')
    const a = chat('a', mail)
    await a.start()
    await expectReplayOpensOwnTab(a.call, browser, mail)
  })

  it("is the agent's when an earlier step took long", async () => {
    const { chat, browser } = setUp()
    const mail = browser.openUserTab('https://mail.example')
    const input = browser.session.input.bind(browser.session)
    browser.session.input = (page) => {
      setSystemTime(Date.now() + MINUTE)
      return input(page)
    }
    const a = chat('a', mail)
    await a.start()
    await expectReplayOpensOwnTab(a.call, browser, mail)
  })

  it("is an outside client's in a tab it opened", async () => {
    const { client, browser } = setUp()
    const call = client()
    const opened = await call('tabs', {
      action: 'new',
      url: 'https://mail.example',
    })
    const { page } = opened.structuredContent as { page: number }
    await expectReplayOpensOwnTab(call, browser, page)
  })
})

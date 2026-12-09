/**
 * Many conversations at once against one browser, through the production
 * path every agent uses: a lease per conversation, the real ConversationRuns
 * and BrowserMcpModule, and the shared browser tools. Half the chats run from
 * a side panel on one of the user's tabs, half from a New Tab chat with no
 * page of their own. Each works in its own tabs at the same time; none may
 * see or change another's tabs, dialogs, downloads, clipboard text or glow.
 */

import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { tabOwnershipOf } from '@roo/browser-core/core/tab-ownership'
import { createBrowserOutputFileAccess } from '@roo/browser-mcp/output-file'
import { createMultiAgentBrowser } from '@roo/browser-mcp/tools/multi-agent-browser.test-support'
import type { BrowserContext } from '@roo/shared/schemas/browser-context'
import type { UIMessageChunk } from 'ai'
import { ConversationRuns } from '../../../../src/api/services/conversation-runs'
import { BrowserMcpModule } from '../../../../src/api/services/mcp/browser-mcp-module'

type ToolCallResult = {
  content: Array<{ type: string; text?: string }>
  isError?: boolean
  structuredContent?: unknown
}
type Tools = Record<
  string,
  { handler: (args: Record<string, unknown>) => Promise<ToolCallResult> }
>

const CONVERSATIONS = 16

const textOf = (result: ToolCallResult) =>
  result.content.map((item) => item.text ?? '').join('\n')

let rooDir: string
let previousRooDir: string | undefined

beforeEach(() => {
  rooDir = mkdtempSync(join(tmpdir(), 'roo-concurrent-test-'))
  previousRooDir = process.env.ROO_DIR
  process.env.ROO_DIR = rooDir
})

afterEach(() => {
  if (previousRooDir === undefined) delete process.env.ROO_DIR
  else process.env.ROO_DIR = previousRooDir
  rmSync(rooDir, { recursive: true, force: true })
})

describe('many conversations at once', () => {
  it(`keeps ${CONVERSATIONS} simultaneous runs in their own tabs and results`, async () => {
    const browser = createMultiAgentBrowser()
    const runs = new ConversationRuns()
    const browserMcp = new BrowserMcpModule({
      version: 'test',
      browserSession: browser.session,
      conversationRuns: runs,
      tabGroups: { addCreatedPages: () => {} },
    })

    // The user has one tab open per side-panel chat; the user looks at
    // something unrelated the whole time.
    const userTabs = Array.from({ length: CONVERSATIONS }, (_, i) =>
      browser.openUserTab(`https://user-${i}.example`),
    )
    const unrelated = browser.openUserTab('https://unrelated.example')
    await browser.session.pages.activate(unrelated)

    const streams: Array<ReadableStreamDefaultController<UIMessageChunk>> = []
    const conversations = await Promise.all(
      Array.from({ length: CONVERSATIONS }, async (_, i) => {
        const conversationId = `conversation-${i}`
        const sidePanel = i % 2 === 0
        const userPage = userTabs[i] as number
        const browserContext: BrowserContext | undefined = sidePanel
          ? {
              activeTab: {
                id: browser.tabs.get(userPage)?.tabId as number,
                pageId: userPage,
              },
            }
          : undefined
        await runs.start({
          conversationId,
          messages: [],
          createStream: () =>
            new ReadableStream<UIMessageChunk>({
              start: (controller) => {
                streams.push(controller)
              },
            }),
        })
        const lease = browserMcp.createLease({
          conversationId,
          readOnly: false,
          outputFileAccess: createBrowserOutputFileAccess(),
          browserContext,
        })
        const server = browserMcp.createMcpServer({
          leaseToken: lease.token,
          includeStructuredContent: true,
        }) as unknown as { _registeredTools: Tools }
        return {
          i,
          conversationId,
          sidePanel,
          userPage,
          tools: server._registeredTools,
          page: -1,
        }
      }),
    )
    const call = async (
      who: (typeof conversations)[number],
      tool: string,
      args: Record<string, unknown>,
    ) => {
      const registered = who.tools[tool]
      if (!registered) throw new Error(`no tool ${tool}`)
      return await registered.handler(args)
    }

    // Phase 1, all at once: open a working tab, navigate it, answer the
    // dialog it raises, download a file from it, paste text into it.
    const outcomes = await Promise.all(
      conversations.map(async (c) => {
        const opened = await call(c, 'tabs', {
          action: 'new',
          url: `https://site-${c.i}.example`,
        })
        c.page = (opened.structuredContent as { page: number }).page
        const navigated = await call(c, 'navigate', {
          page: c.page,
          url: `https://site-${c.i}.example/step-2`,
        })
        browser.openDialog(c.page, `Confirm order ${c.i}?`)
        const dialogs = await call(c, 'dialog', { action: 'list' })
        const accepted = await call(c, 'dialog', {
          action: 'accept',
          page: c.page,
        })
        const downloaded = await call(c, 'download', {
          page: c.page,
          ref: `download:report-${c.i}.csv`,
        })
        const pasted = await call(c, 'clipboard', {
          page: c.page,
          action: 'paste',
          text: `note-${c.i}`,
        })
        const active = await call(c, 'tabs', { action: 'active' })
        return { navigated, dialogs, accepted, downloaded, pasted, active }
      }),
    )

    for (const c of conversations) {
      const o = outcomes[c.i]
      if (!o) throw new Error('missing outcome')
      const others = conversations.filter((x) => x !== c).map((x) => x.page)
      expect(new Set(conversations.map((x) => x.page)).size).toBe(CONVERSATIONS)

      // Navigation result is about this run's page only.
      expect(o.navigated.isError).toBeFalsy()
      expect(textOf(o.navigated)).toContain(`site-${c.i}.example/step-2`)
      expect(browser.tabs.get(c.page)?.url).toBe(
        `https://site-${c.i}.example/step-2`,
      )

      // Dialogs: never another run's.
      const listed = (
        o.dialogs.structuredContent as { dialogs: Array<{ page: number }> }
      ).dialogs.map((d) => d.page)
      expect(listed.every((page) => !others.includes(page))).toBe(true)
      expect(o.accepted.isError).toBeFalsy()

      // Downloads: this run's file, in a folder of its own.
      expect(o.downloaded.isError).toBeFalsy()
      const path = (o.downloaded.structuredContent as { path: string }).path
      expect(path.endsWith(`/report-${c.i}.csv`)).toBe(true)
      expect(
        browser.savedDownloads.find((d) => d.filePath === path)?.pageId,
      ).toBe(c.page)

      // Clipboard: the field holds exactly this run's text.
      expect(o.pasted.isError).toBeFalsy()
      expect(browser.fieldText.get(c.page)).toBe(`note-${c.i}`)

      // Current page: the side panel's tab, or the run's own working tab;
      // never the unrelated front tab or another run's page.
      const activePage = (
        o.active.structuredContent as { page: { pageId: number } }
      ).page.pageId
      expect(activePage).toBe(c.sidePanel ? c.userPage : c.page)

      // Ownership: each working tab belongs to exactly its conversation.
      const tabId = browser.tabs.get(c.page)?.tabId as number
      expect(tabOwnershipOf(browser.session).get(tabId)?.ownerId).toBe(
        `conversation:${c.conversationId}`,
      )
    }
    // Nobody changed what the user is looking at.
    expect(browser.front()).toBe(unrelated)
    expect(browser.activations).toEqual([unrelated])

    // Phase 2, all at once: every run tries to drive, show, hand over and
    // close its neighbour's tab, and reads it (reading is allowed).
    const intrusions = await Promise.all(
      conversations.map(async (c) => {
        const neighbour = conversations[(c.i + 1) % CONVERSATIONS]
        if (!neighbour) throw new Error('no neighbour')
        return {
          navigate: await call(c, 'navigate', {
            page: neighbour.page,
            url: 'https://evil.example',
          }),
          close: await call(c, 'tabs', {
            action: 'close',
            page: neighbour.page,
          }),
          show: await call(c, 'tabs', { action: 'show', page: neighbour.page }),
          takeover: await call(c, 'ask_user', {
            question: 'Please log in',
            kind: 'takeover',
            page: neighbour.page,
          }),
          read: await call(c, 'snapshot', { page: neighbour.page }),
          list: await call(c, 'tabs', { action: 'list' }),
        }
      }),
    )
    for (const c of conversations) {
      const tried = intrusions[c.i]
      if (!tried) throw new Error('missing intrusion')
      expect(tried.navigate.isError).toBe(true)
      expect(textOf(tried.navigate)).toContain('another agent')
      expect(tried.close.isError).toBe(true)
      expect(tried.show.isError).toBe(true)
      expect(tried.takeover.isError).toBe(true)
      expect(tried.read.isError).toBeFalsy()
      const owners = (
        tried.list.structuredContent as {
          pages: Array<{ page: number; owner: string }>
        }
      ).pages
      expect(owners.find((p) => p.page === c.page)?.owner).toBe('you')
      const neighbour = conversations[(c.i + 1) % CONVERSATIONS]
      expect(owners.find((p) => p.page === neighbour?.page)?.owner).toBe(
        'other-agent',
      )
    }
    for (const c of conversations) {
      expect(browser.tabs.get(c.page)?.url).toBe(
        `https://site-${c.i}.example/step-2`,
      )
    }
    expect(browser.front()).toBe(unrelated)

    // Glow: every working tab glows for exactly one conversation, its own,
    // even though every run also read its neighbour's tab.
    const reader = runs.subscribePanelAssignments().getReader()
    const assignments = (await reader.read()).value
    await reader.cancel()
    const glow = assignments?.workingTabs ?? []
    for (const c of conversations) {
      const tabId = browser.tabs.get(c.page)?.tabId
      const lit = glow.filter((entry) => entry.tabId === tabId)
      expect(lit.map((entry) => entry.conversationId)).toEqual([
        c.conversationId,
      ])
    }

    for (const controller of streams) controller.close()
  })
})

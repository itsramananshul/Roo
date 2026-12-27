/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

/**
 * Cuts a turn of an agent that ignores the cancel, sends the next message, and
 * calls a browser tool through the agent's connection all the while. Prints
 * what happened as one JSON line.
 *
 * Real: ChatService, ConversationRuns, BrowserMcpModule, AcpAgentRuntime and
 * acpx, against fake-acp-agent.ts. It runs as its own process because other
 * test files replace `acpx/runtime` with `mock.module`.
 *
 * Usage: ROO_DIR=<temp folder> bun late-tools-probe.ts <stop|steer>
 */

import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createAcpxProvider } from '@roo/acpx-ai-provider'
import type { BrowserSession } from '@roo/browser-core/core/session'
import { ChatService } from '../../../../../src/api/services/chat-service'
import { ConversationRuns } from '../../../../../src/api/services/conversation-runs'
import { BrowserMcpModule } from '../../../../../src/api/services/mcp/browser-mcp-module'
import { AcpAgentRuntime } from '../../../../../src/lib/agents/acp/acp-agent-runtime'

type ToolServer = {
  _registeredTools: Record<
    string,
    { handler: (args: unknown) => Promise<{ isError?: boolean }> }
  >
}

const plan = process.argv[2]
const dir = process.env.ROO_DIR
if (!dir) throw new Error('ROO_DIR must name a temp folder')
const log = join(dir, 'agent.log')
const AGENT_ID = '4a815af8-7555-4d65-b789-3be98f567a2d'
const conversationId = crypto.randomUUID()

const requests = () =>
  (existsSync(log) ? readFileSync(log, 'utf8') : '')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { method: string; pid: number })
const prompts = () =>
  requests().filter(({ method }) => method === 'session/prompt').length

function isAlive(pid: number | undefined): boolean {
  if (pid === undefined) return false
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

async function until(condition: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 20_000
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`)
    await Bun.sleep(20)
  }
}

let tabsOpened = 0
const openedPages = new Map<
  number,
  { pageId: number; tabId: number; url: string; windowId: number }
>()
const runs = new ConversationRuns()
const browserMcp = new BrowserMcpModule({
  version: 'test',
  browserSession: {
    pages: {
      list: async () => [],
      getInfo: (pageId: number) => openedPages.get(pageId),
      getTabId: (pageId: number) => openedPages.get(pageId)?.tabId,
      newPage: async () => {
        tabsOpened += 1
        openedPages.set(tabsOpened, {
          pageId: tabsOpened,
          tabId: 100 + tabsOpened,
          url: 'about:blank',
          windowId: 1,
        })
        return tabsOpened
      },
    },
  } as unknown as BrowserSession,
  conversationRuns: runs,
  tabGroups: { addCreatedPages: () => {} },
})
let leaseToken = ''
const service = new ChatService({
  sessionStore: {
    get: () => undefined,
    set: () => {},
    remove: () => false,
    delete: async () => false,
    count: () => 0,
  } as never,
  browser: {
    resolveTabIds: async () => new Map(),
    listPages: async () => [],
  } as never,
  browserMcp: {
    createLease: (input) => {
      const lease = browserMcp.createLease(input)
      leaseToken = lease.token
      return lease
    },
  },
  serverPort: 1,
  conversationRuns: runs,
  acpAgentStore: {
    get: async () => ({
      id: AGENT_ID,
      name: 'Fake',
      type: 'custom' as const,
      customConfig: { command: 'fake' },
      createdAt: 1,
      updatedAt: 1,
    }),
  },
  acpRuntime: new AcpAgentRuntime({
    serverPort: 1,
    rooDir: dir,
    stateDir: join(dir, 'state'),
    cancelGraceMs: 1_500,
    createProvider: (settings) =>
      createAcpxProvider({
        ...settings,
        agentRegistryOverrides: {
          [settings.agent]: [
            'env',
            'FAKE_ACP_SCENARIO=stuck,silent',
            `FAKE_ACP_LOG=${log}`,
            process.execPath,
            join(import.meta.dir, 'fake-acp-agent.ts'),
          ],
        },
      }),
  }),
})

const send = (message: string) =>
  service.processMessage(
    {
      target: { type: 'custom', agentId: AGENT_ID },
      conversationId,
      message,
      isScheduledTask: false,
      mode: 'agent',
      origin: 'sidepanel',
      historyMode: 'cloud',
      memoryEnabled: false,
    },
    new AbortController().signal,
  )

/** A tool call as the agent's own MCP connection makes it. */
async function openTab(): Promise<'ran' | 'refused'> {
  const server = browserMcp.createMcpServer({ leaseToken })
  const { tabs } = (server as unknown as ToolServer)._registeredTools
  const result = await tabs.handler({ action: 'new', url: 'about:blank' })
  return result.isError ? 'refused' : 'ran'
}

const result: Record<string, unknown> = {}
try {
  void send('first task').catch(() => {})
  await until(() => prompts() === 1, 'the first prompt')
  const oldAgent = requests()[0]?.pid
  result.firstTurn = await openTab()

  if (plan === 'steer') {
    runs.enqueueSteer(conversationId, 'never mind')
    await until(
      () => runs.interruptTurn(conversationId) === 'interrupted',
      'the interrupt',
    )
  } else {
    await service.stop(conversationId)
    result.afterStop = await openTab()
    void send('never mind').catch(() => {})
    await until(
      () => runs.activeRun(conversationId) !== undefined,
      'the next run',
    )
  }

  const late = new Set<string>()
  while (isAlive(oldAgent)) {
    late.add(await openTab())
    await Bun.sleep(50)
  }
  result.whileOldAgentLives = [...late]
  await until(() => prompts() === 2, 'the next prompt')
  result.nextTurn = await openTab()
  result.tabsOpened = tabsOpened
} catch (cause) {
  result.error = cause instanceof Error ? cause.message : String(cause)
}
for (const pid of new Set(requests().map((request) => request.pid))) {
  try {
    process.kill(pid, 'SIGKILL')
  } catch {
    // Already gone.
  }
}
process.stdout.write(`${JSON.stringify({ lateTools: result })}\n`)
process.exit(0)

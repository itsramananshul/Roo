/**
 * @license
 * Copyright 2025 BrowserOS
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import {
  type BrowserOutputFileAccess,
  withBrowserOutputFileAccess,
} from '@roo/browser-mcp/output-file'
import { writeTempToolOutputFile } from '@roo/browser-mcp/tools/output-file'
import type { UIMessageChunk } from 'ai'
import { ChatService } from '../../../src/api/services/chat-service'
import { ConversationRuns } from '../../../src/api/services/conversation-runs'
import type {
  BrowserToolLeaseInput,
  BrowserToolLeaseTurn,
} from '../../../src/api/services/mcp/browser-mcp-module'
import {
  AcpAgentPreparationError,
  AcpAgentSessionBusyError,
  type AcpAgentStreamInput,
} from '../../../src/lib/agents/acp/acp-agent-runtime'
import type { AcpBackgroundReply } from '../../../src/lib/agents/acp/background-replies'
import type { AcpAgentDefinition } from '../../../src/lib/agents/agent-types'
import { removeIncognitoLeftovers } from '../../../src/lib/incognito-files'
import type { EndedRun } from '../../../src/lib/risky-downloads/risky-downloads'
import { ensureSandboxWorkspace } from '../../../src/tools/sandbox/workspace'

const AGENT_ID = '4a815af8-7555-4d65-b789-3be98f567a2d'
const OTHER_AGENT_ID = '4a815af8-7555-4d65-b789-3be98f567a2e'

function acpAgent(type: AcpAgentDefinition['type'] = 'claude') {
  return {
    id: AGENT_ID,
    name: type === 'claude' ? 'Claude Code' : 'Codex',
    type,
    workingDirectory: '/agent/default',
    createdAt: 1,
    updatedAt: 1,
  } satisfies AcpAgentDefinition
}

function deps(
  options: {
    agent?: AcpAgentDefinition | null
    streamError?: Error
    firstStreamError?: Error
    /** What happens while the agent is at work. */
    atWork?: () => void
    /** Keeps the agent at work until this settles. */
    working?: Promise<void>
  } = {},
) {
  const calls: AcpAgentStreamInput[] = []
  const warmCalls: Array<Record<string, unknown>> = []
  const close = mock(async () => true)
  const leases: Array<{
    token: string
    readOnly: boolean
    revoked: boolean
    contextUpdates: unknown[]
    outputFileAccess: BrowserOutputFileAccess
    /** How each turn may open Roo's own pages and local files. */
    pageRules: unknown[]
  }> = []
  let streamAttempt = 0
  const backgroundListeners: Array<(reply: AcpBackgroundReply) => void> = []
  const endAfterStop = mock(() => {})
  const acpRuntime = {
    subscribeBackgroundReplies(listener: (reply: AcpBackgroundReply) => void) {
      backgroundListeners.push(listener)
      return () => {}
    },
    endAfterStop,
    async stream(input: AcpAgentStreamInput) {
      const error =
        streamAttempt === 0 && options.firstStreamError
          ? options.firstStreamError
          : options.streamError
      streamAttempt += 1
      if (error) throw error
      calls.push(input)
      options.atWork?.()
      const id = `assistant-${calls.length}`
      const finish = (isAborted: boolean) =>
        input.onFinish?.({
          messages: [
            ...input.messages,
            { id, role: 'assistant', parts: [{ type: 'text', text: 'done' }] },
          ],
          isAborted,
        })
      const reply: UIMessageChunk[] = [
        { type: 'text-start', id: 'text-1' },
        { type: 'text-delta', id: 'text-1', delta: 'done' },
        { type: 'text-end', id: 'text-1' },
        { type: 'finish', finishReason: 'stop' },
      ]
      const { working } = options
      if (working) {
        const { abortSignal } = input
        const stopped = new Promise<void>((resolve) =>
          abortSignal?.addEventListener('abort', () => resolve()),
        )
        return new ReadableStream<UIMessageChunk>({
          async start(controller) {
            await Promise.race([working, stopped])
            await finish(abortSignal?.aborted === true)
            if (abortSignal?.aborted) return controller.close()
            for (const chunk of reply) controller.enqueue(chunk)
            controller.close()
          },
        })
      }
      await finish(false)
      return chunks(reply)
    },
    async warm(input: Record<string, unknown>) {
      warmCalls.push(input)
    },
    close,
  }
  const conversationStore = {
    get: mock(async () => null),
    getAccessMode: async () => undefined,
    setAccessMode: async () => false,
    save: mock(async () => ({
      id: '',
      targetType: 'claude' as const,
      lastMessagedAt: 1,
      createdAt: 1,
      updatedAt: 1,
    })),
  }
  const getAgent = mock(async (id: string) =>
    options.agent === undefined ? { ...acpAgent(), id } : options.agent,
  )
  const resolveTabIds = mock(async () => new Map<number, number>())
  /** What a page that starts a download after the run would run. */
  const late: Array<(work: () => Promise<void>) => Promise<boolean>> = []
  const lateModes: string[] = []
  const ended: EndedRun[] = []
  /** What went into the result of a scheduled run: chat, text. */
  const taskNotices: string[][] = []
  const conversationRuns = new ConversationRuns()
  const service = new ChatService({
    conversationRuns,
    sessionStore: {
      get: () => undefined,
      set: () => {},
      remove: () => false,
      delete: async () => false,
      count: () => 0,
    } as never,
    browser: {
      resolveTabIds,
    } as never,
    browserMcp: {
      noteRunEnded: (_conversationId: string, run: EndedRun) => {
        late.push(run.reopen)
        lateModes.push(run.accessMode())
        ended.push(run)
      },
      createLease: mock((input: BrowserToolLeaseInput) => {
        const lease = {
          token: `acp-test-lease-${leases.length + 1}`,
          readOnly: input.readOnly ?? false,
          revoked: false,
          contextUpdates: [] as unknown[],
          outputFileAccess: input.outputFileAccess,
          pageRules: [[input.accessMode, input.workspaceDir]] as unknown[],
        }
        leases.push(lease)
        return {
          token: lease.token,
          updateBrowserContext: mock((browserContext: unknown) => {
            lease.contextUpdates.push(browserContext)
          }),
          updateTurn: mock((turn: BrowserToolLeaseTurn) => {
            lease.pageRules.push([turn.accessMode, turn.workspaceDir])
          }),
          revoke: mock(() => {
            lease.revoked = true
          }),
        }
      }),
    } as never,
    serverPort: 9100,
    acpAgentStore: { get: getAgent },
    acpRuntime: acpRuntime as never,
    conversationStore: conversationStore as never,
    runStates: {
      get: async () => undefined,
      begin: async () => {},
      updateProgress: async () => {},
      finish: async () => {},
      delete: async () => {},
    } as never,
    tellScheduledRun: (...notice) => taskNotices.push(notice),
    lateReplyViewMs: 60,
  })
  return {
    calls,
    close,
    conversationRuns,
    ended,
    late,
    lateModes,
    leases,
    service,
    conversationStore,
    getAgent,
    resolveTabIds,
    taskNotices,
    warmCalls,
    endAfterStop,
    background: (reply: AcpBackgroundReply) => {
      for (const listener of backgroundListeners) listener(reply)
    },
  }
}

describe('a download after the agent has finished', () => {
  async function finishedChat() {
    const fixture = deps()
    const conversationId = crypto.randomUUID()
    const response = await fixture.service.processMessage(
      {
        target: { type: 'claude', agentId: AGENT_ID },
        conversationId,
        message: 'get the installer',
        accessMode: 'manual',
        isScheduledTask: false,
        mode: 'agent',
        origin: 'sidepanel',
      },
      new AbortController().signal,
    )
    await response.text()
    await Bun.sleep(5)
    expect(fixture.late).toHaveLength(1)
    expect(fixture.lateModes).toEqual(['manual'])
    const runs = fixture.conversationRuns
    const texts = () =>
      runs
        .getSnapshot(conversationId)
        ?.messages.at(-1)
        ?.parts.flatMap((part) => (part.type === 'text' ? [part.text] : []))
    return { ...fixture, conversationId, runs, texts }
  }

  it('is a run of the same chat, and what Roo says joins the last reply', async () => {
    const { late, runs, conversationId, calls, conversationStore, texts } =
      await finishedChat()
    let shown = ''
    const reopened = await late[0](async () => {
      const run = runs.activeRun(conversationId)
      // An open side panel starts from the saved reply and follows the run.
      expect(texts()).toEqual(['done'])
      expect(run?.accessMode).toBe('manual')
      expect(run?.tellUser('**Be careful**')).toBe(true)
    })
    shown = await new Response(
      runs
        .subscribe(conversationId)
        .pipeThrough(
          new TransformStream({
            transform: (chunk, out) => out.enqueue(JSON.stringify(chunk)),
          }),
        )
        .pipeThrough(new TextEncoderStream()),
    ).text()
    expect(reopened).toBe(true)
    expect(shown.indexOf('"start"')).toBeLessThan(shown.indexOf('Be careful'))
    expect(texts()).toEqual(['done', '\n\n**Be careful**\n\n'])
    expect(JSON.stringify(conversationStore.save.mock.lastCall)).toContain(
      'Be careful',
    )
    // No agent was started for it.
    expect(calls).toHaveLength(1)
    expect(runs.getSnapshot(conversationId)?.status).toBe('completed')
  })

  it('answers a message typed meanwhile as the next turn', async () => {
    const { late, runs, conversationId, calls } = await finishedChat()
    await late[0](async () => {
      expect(runs.steer(conversationId, 'and now the manual')).toBe(true)
    })
    while (calls.length < 2) await Bun.sleep(5)
    expect(JSON.stringify(calls[1].messages)).toContain('and now the manual')
  })

  it('gives way to a turn that has started, and to Stop', async () => {
    const { late, runs, conversationId } = await finishedChat()
    let release = () => {}
    const first = late[0](
      () =>
        new Promise((resolve) => {
          release = resolve
        }),
    )
    await Bun.sleep(5)
    expect(await late[0](async () => {})).toBe(false)
    expect(await runs.stop(conversationId)).toBe(true)
    release()
    expect(await first).toBe(true)
    await runs.delete(conversationId)
    expect(await late[0](async () => {})).toBe(false)
  })
})

describe('the files of an incognito chat', () => {
  const previous = process.env.ROO_DIR
  let dir: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'roo-incognito-files-'))
    process.env.ROO_DIR = dir
  })

  afterEach(() => {
    if (previous === undefined) delete process.env.ROO_DIR
    else process.env.ROO_DIR = previous
    rmSync(dir, { recursive: true, force: true })
  })

  /** A chat with a note in its scratch folder and a large tool output. */
  async function chat(
    fixture: ReturnType<typeof deps>,
    options: { persist?: boolean; tabId?: number } = {},
  ) {
    const conversationId = crypto.randomUUID()
    const send = async (tabId = options.tabId, persist = options.persist) => {
      const response = await fixture.service.processMessage(
        {
          target: { type: 'claude', agentId: AGENT_ID },
          conversationId,
          message: 'hello',
          persist,
          isScheduledTask: false,
          mode: 'agent',
          origin: 'sidepanel',
          ...(tabId !== undefined && {
            browserContext: { activeTab: { id: tabId, url: 'https://a.test' } },
          }),
        },
        new AbortController().signal,
      )
      await response.text()
    }
    const saveOutput = () =>
      withBrowserOutputFileAccess(fixture.leases.at(-1)?.outputFileAccess, () =>
        writeTempToolOutputFile({
          toolName: 'read',
          extension: 'txt',
          content: 'private page',
        }),
      )
    await send()
    const note = join(await ensureSandboxWorkspace(conversationId), 'note.txt')
    writeFileSync(note, 'private notes')
    const output = await saveOutput()
    const files = () => [note, output].filter((path) => existsSync(path)).length
    expect(files()).toBe(2)
    return { conversationId, send, files, output, saveOutput }
  }

  it('go when its last tab closes', async () => {
    const fixture = deps()
    const { send, files } = await chat(fixture, { persist: false, tabId: 22 })
    await send(23)

    await fixture.service.removePanelTab(22)
    expect(files()).toBe(2)
    await fixture.service.removePanelTab(99)
    expect(files()).toBe(2)
    await fixture.service.removePanelTab(23)
    expect(files()).toBe(0)
    expect(readdirSync(join(dir, 'incognito'))).toEqual([])
  })

  it('stay while the panel has moved to another tab', async () => {
    const fixture = deps()
    const { conversationId, files } = await chat(fixture, {
      persist: false,
      tabId: 22,
    })
    const chats = [conversationId]

    await fixture.service.removePanelTab(22, { closed: chats, shown: chats })
    // Another browser profile closes its tabs and knows nothing of the chat.
    await fixture.service.removePanelTab(40, { closed: ['other'], shown: [] })
    expect(files()).toBe(2)
    await fixture.service.removePanelTab(23, { closed: chats, shown: [] })
    expect(files()).toBe(0)
  })

  it('stay when the browser gives the tab another id', async () => {
    const fixture = deps()
    const { files } = await chat(fixture, { persist: false, tabId: 22 })

    fixture.service.replacePanelTab(22, 31)
    await fixture.service.removePanelTab(22)
    expect(files()).toBe(2)
    await fixture.service.removePanelTab(31)
    expect(files()).toBe(0)
  })

  it('never go with those of a normal chat', async () => {
    const fixture = deps()
    const normal = await chat(fixture, { tabId: 22 })
    const chats = { closed: [normal.conversationId], shown: [] }

    await fixture.service.removePanelTab(22, chats)
    expect(normal.files()).toBe(2)
    // It goes on in an incognito window, and is still in the history.
    await normal.send(23, false)
    const later = await normal.saveOutput()
    await fixture.service.removePanelTab(23, chats)
    expect(normal.files()).toBe(2)
    expect(existsSync(later)).toBe(true)
    expect(dirname(normal.output)).toBe(dirname(later))
    expect(existsSync(join(dir, 'incognito'))).toBe(false)
  })

  it('stay once the chat goes on as a normal one', async () => {
    const fixture = deps()
    const { conversationId, send, files } = await chat(fixture, {
      persist: false,
      tabId: 22,
    })
    await send(22, true)

    await fixture.service.removePanelTab(22, {
      closed: [conversationId],
      shown: [],
    })
    expect(files()).toBe(2)
    expect(readdirSync(join(dir, 'incognito'))).toEqual([])
  })

  it('are found again by the next server', async () => {
    const { files } = await chat(deps(), { persist: false, tabId: 22 })
    const normal = await chat(deps(), { tabId: 23 })

    await removeIncognitoLeftovers(async () => false)
    expect(files()).toBe(0)
    expect(normal.files()).toBe(2)
  })
})

describe('an ACP reply after the turn ends', () => {
  async function chat(options: Parameters<typeof deps>[0] = {}) {
    const fixture = deps(options)
    const conversationId = crypto.randomUUID()
    const send = async (message: string, extra: object = {}) => {
      const response = await fixture.service.processMessage(
        {
          target: { type: 'claude', agentId: AGENT_ID },
          conversationId,
          message,
          accessMode: 'full',
          isScheduledTask: false,
          mode: 'agent',
          origin: 'sidepanel',
          ...extra,
        },
        new AbortController().signal,
      )
      const text = await response.text()
      await Bun.sleep(5)
      return { status: response.status, text }
    }
    const reply = (replyId: string, text: string, agentId = AGENT_ID) =>
      fixture.background({ agentId, conversationId, replyId, text })
    const status = () =>
      fixture.conversationRuns.getSnapshot(conversationId)?.status
    const over = async () => {
      await Bun.sleep(20)
      while (status() === 'running') await Bun.sleep(5)
      await Bun.sleep(5)
    }
    const texts = (messages: unknown) =>
      (messages as { role: string; parts: { text?: string }[] }[]).map(
        ({ role, parts }) =>
          `${role}: ${parts.map(({ text }) => text?.trim()).join('|')}`,
      )
    const shown = () =>
      texts(fixture.conversationRuns.getSnapshot(conversationId)?.messages)
    const saved = () =>
      texts(
        (
          fixture.conversationStore.save.mock.lastCall as unknown as [
            { messages: unknown },
          ]
        )[0].messages,
      )
    return {
      ...fixture,
      conversationId,
      send,
      reply,
      status,
      over,
      shown,
      saved,
    }
  }
  const FIRST = ['user: start it', 'assistant: done']

  it('appears as a new message in the chat and is saved', async () => {
    const view = await chat()
    await view.send('start it')
    view.reply('r1', 'The build finished.')
    await Bun.sleep(20)
    // Open views only join a run that still goes on.
    expect(view.status()).toBe('running')
    await view.over()

    expect(view.status()).toBe('completed')
    const all = [...FIRST, 'assistant: The build finished.']
    expect(view.shown()).toEqual(all)
    expect(view.saved()).toEqual(all)
    expect(view.calls).toHaveLength(1)
  })

  it('grows as one message, and another answer is one of its own', async () => {
    const view = await chat()
    await view.send('start it')
    view.reply('r1', 'Tests are')
    await view.over()
    view.reply('r1', 'Tests are green.')
    await view.over()
    view.reply('r2', 'Deployed.')
    await view.over()
    const all = [
      ...FIRST,
      'assistant: Tests are green.',
      'assistant: Deployed.',
    ]
    expect(view.shown()).toEqual(all)
    expect(view.saved()).toEqual(all)
  })

  it('leaves the answers of earlier turns alone', async () => {
    const view = await chat()
    await view.send('start it')
    view.reply('r1', 'First is ready.')
    await view.over()
    await view.send('one more')
    view.reply('r2', 'Second is ready.')
    await view.over()
    expect(view.saved()).toEqual([
      ...FIRST,
      'assistant: First is ready.',
      'user: one more',
      'assistant: done',
      'assistant: Second is ready.',
    ])
  })

  it('takes a message sent while it is being shown', async () => {
    const view = await chat()
    await view.send('start it')
    view.reply('r1', 'Ready.')
    await Bun.sleep(20)
    expect(view.status()).toBe('running')
    expect((await view.send('thanks')).status).toBe(200)
    expect(view.calls).toHaveLength(2)
    expect(view.saved()).toEqual([
      ...FIRST,
      'assistant: Ready.',
      'user: thanks',
      'assistant: done',
    ])
  })

  it('takes a message queued while it is being shown', async () => {
    const view = await chat()
    await view.send('start it')
    view.reply('r1', 'Ready.')
    await Bun.sleep(20)
    expect(await view.service.steer(view.conversationId, 'thanks')).toBe(true)
    await view.over()
    await view.over()
    expect(view.calls).toHaveLength(2)
    expect(view.saved()).toContain('user: thanks')
  })

  it('joins the next reply only with what was not shown yet', async () => {
    let atWork = () => {}
    const view = await chat({ atWork: () => atWork() })
    await view.send('start it')
    view.reply('r1', 'Tests are')
    await view.over()
    atWork = () => view.reply('r1', 'Tests are green.')
    const { text } = await view.send('and now?')
    expect(text).toContain('green.')
    expect(text).not.toContain('Tests are')
    expect(JSON.stringify(view.saved()).match(/Tests are/g)).toHaveLength(1)
    expect(JSON.stringify(view.saved()).match(/green\./g)).toHaveLength(1)
  })

  it('is not saved for a chat that is not kept', async () => {
    const view = await chat()
    await view.send('start it', { persist: false })
    view.reply('r1', 'Ready.')
    await view.over()
    expect(view.shown()).toEqual([...FIRST, 'assistant: Ready.'])
    expect(view.conversationStore.save).not.toHaveBeenCalled()
  })

  it('does not bring back a chat that is being deleted', async () => {
    const view = await chat()
    await view.send('start it')
    const closing = Promise.withResolvers<boolean>()
    view.close.mockImplementation(() => closing.promise)
    const saves = view.conversationStore.save.mock.calls.length
    const deleted = view.service.deleteSession(view.conversationId)
    await Bun.sleep(5)
    view.reply('r1', 'Ready.')
    await Bun.sleep(5)
    closing.resolve(true)
    await deleted
    await Bun.sleep(150)
    expect(view.status()).toBeUndefined()
    expect(view.conversationStore.save.mock.calls).toHaveLength(saves)
  })

  it('goes to no other chat, and not to a chat of another agent', async () => {
    const view = await chat()
    await view.send('start it')
    view.reply('r1', 'Ready.', OTHER_AGENT_ID)
    view.background({
      agentId: AGENT_ID,
      conversationId: crypto.randomUUID(),
      replyId: 'r1',
      text: 'Ready.',
    })
    await view.over()
    expect(view.shown()).toEqual(FIRST)
  })

  it('ends the agent when the user stops it', async () => {
    const view = await chat()
    await view.send('start it')
    view.reply('r1', 'Ready.')
    await Bun.sleep(20)
    await view.service.stop(view.conversationId)
    expect(view.endAfterStop).toHaveBeenCalledWith(
      AGENT_ID,
      view.conversationId,
    )
    await view.over()
    expect(view.saved()).toEqual([...FIRST, 'assistant: Ready.'])
  })
})

describe('what Roo says about a download in a scheduled task', () => {
  const NOTICE = '**Be careful**'

  async function finishedTask(isScheduledTask = true, toldAtWork = '') {
    const conversationId = crypto.randomUUID()
    const fixture = deps({
      atWork: () => {
        if (!toldAtWork) return
        fixture.conversationRuns.activeRun(conversationId)?.tellUser(toldAtWork)
      },
    })
    const response = await fixture.service.processMessage(
      {
        target: { type: 'claude', agentId: AGENT_ID },
        conversationId,
        message: 'get the installer',
        // The mode the chat route gives a request that names none.
        accessMode: 'full',
        isScheduledTask,
        mode: 'agent',
        origin: 'sidepanel',
      },
      new AbortController().signal,
    )
    await response.text()
    await Bun.sleep(5)
    return { ...fixture, conversationId }
  }

  it('goes into the result of that run while it is going', async () => {
    const { conversationId, taskNotices } = await finishedTask(true, NOTICE)
    expect(taskNotices).toEqual([[conversationId, NOTICE]])
  })

  it('goes there after its end too, without a new turn in the chat', async () => {
    const { conversationId, conversationRuns, ended, taskNotices } =
      await finishedTask()
    const run = conversationRuns.latestRun(conversationId)
    ended[0].tellTask?.(NOTICE)
    expect(taskNotices).toEqual([[conversationId, NOTICE]])
    expect(conversationRuns.latestRun(conversationId)).toEqual(run)
    expect(conversationRuns.getSnapshot(conversationId)?.status).toBe(
      'completed',
    )
  })

  it('stays in the chat for a chat', async () => {
    const { conversationId, conversationRuns, ended, late, taskNotices } =
      await finishedTask(false, NOTICE)
    expect(ended[0].tellTask).toBeUndefined()
    await late[0](async () => {
      conversationRuns.activeRun(conversationId)?.tellUser(NOTICE)
    })
    expect(taskNotices).toEqual([])
  })
})

describe('a custom app that a coding agent cannot reach', () => {
  const NOTE =
    'Roo could not connect to the custom app “Notes”. Its tools are left out of this chat.'

  /** A server for the app, which answers once `ready` settles. */
  function app(ready?: Promise<void>, works = false) {
    let asked = 0
    const server = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      idleTimeout: 0,
      async fetch(request) {
        asked += 1
        await ready
        if (!works) return new Response('gone', { status: 404 })
        if (request.method !== 'POST') return new Response('', { status: 405 })
        const { id, method } = (await request.json()) as {
          id?: number
          method: string
        }
        if (id === undefined) return new Response(null, { status: 202 })
        const result =
          method === 'initialize'
            ? {
                protocolVersion: '2025-03-26',
                capabilities: { tools: {} },
                serverInfo: { name: 'test', version: '1' },
              }
            : { tools: [] }
        return Response.json({ jsonrpc: '2.0', id, result })
      },
    })
    servers.push(server)
    return {
      url: `http://127.0.0.1:${server.port}/mcp?key=fake-key`,
      asked: () => asked,
    }
  }
  const servers: { stop(force: boolean): unknown }[] = []
  afterEach(async () => {
    for (const server of servers.splice(0)) await server.stop(true)
  })

  function chat(options: Parameters<typeof deps>[0] = {}) {
    const fixture = deps(options)
    const conversationId = crypto.randomUUID()
    const send = async (url: string, extra: object = {}) => {
      const response = await fixture.service.processMessage(
        {
          target: { type: 'claude', agentId: AGENT_ID },
          conversationId,
          message: 'look it up',
          accessMode: 'full',
          isScheduledTask: false,
          mode: 'agent',
          origin: 'sidepanel',
          browserContext: { customMcpServers: [{ name: 'Notes', url }] },
          ...extra,
        } as never,
        new AbortController().signal,
      )
      return await response.text()
    }
    const said = () =>
      JSON.stringify(
        fixture.conversationRuns.getSnapshot(conversationId)?.messages,
      ).split(NOTE).length - 1
    const saved = () =>
      JSON.stringify(fixture.conversationStore.save.mock.lastCall)
    /** Waits until the check has come to its end. */
    const until = async (isSo: () => boolean) => {
      for (let i = 0; i < 200 && !isSo(); i++) await Bun.sleep(5)
      await Bun.sleep(30)
    }
    return { ...fixture, conversationId, send, said, saved, until }
  }

  it('is named once, and the turn does not wait for the check', async () => {
    const slow = Promise.withResolvers<void>()
    const { url } = app(slow.promise)
    const { send, said, saved, until, calls } = chat()
    expect(await send(url)).toContain('done')
    expect(said()).toBe(0)

    slow.resolve()
    await until(() => said() > 0)
    expect(said()).toBe(1)
    expect(saved()).toContain(NOTE)
    // An address can hold a key.
    expect(saved()).not.toContain('fake-key')

    await send(url)
    await Bun.sleep(80)
    expect(said()).toBe(1)
    // It was no turn of the agent.
    expect(calls).toHaveLength(2)
  })

  it('is named in the reply when the turn is still going', async () => {
    const working = Promise.withResolvers<void>()
    const { url } = app()
    const { send, said, saved } = chat({ working: working.promise })
    const reply = send(url)
    await Bun.sleep(80)
    working.resolve()
    expect(await reply).toContain(NOTE)
    await Bun.sleep(20)
    expect(said()).toBe(1)
    expect(saved()).toContain(NOTE)
  })

  it('is not named when it connects', async () => {
    const { url, asked } = app(undefined, true)
    const { send, said, until } = chat()
    await send(url)
    await until(() => asked() > 1)
    expect(asked()).toBeGreaterThan(1)
    expect(said()).toBe(0)
  })

  it('is not named after a Stop, but with the next message', async () => {
    const slow = Promise.withResolvers<void>()
    const { url } = app(slow.promise)
    const never = Promise.withResolvers<void>()
    const { send, said, until, service, conversationId } = chat({
      working: never.promise,
    })
    const reply = send(url).catch(() => '')
    await Bun.sleep(20)
    await service.stop(conversationId)
    slow.resolve()
    await reply
    await Bun.sleep(80)
    expect(said()).toBe(0)
    never.resolve()
    await send(url)
    await until(() => said() > 0)
    expect(said()).toBe(1)
  })

  it('does not bring back a chat deleted meanwhile', async () => {
    const slow = Promise.withResolvers<void>()
    const { url } = app(slow.promise)
    const { send, service, conversationId, conversationRuns } = chat()
    await send(url)
    await service.deleteConversation(conversationId)
    slow.resolve()
    await Bun.sleep(80)
    expect(conversationRuns.getSnapshot(conversationId)).toBeUndefined()
  })

  it('is named in the result of a scheduled task, also after its end', async () => {
    const slow = Promise.withResolvers<void>()
    const { url } = app(slow.promise)
    const { send, until, taskNotices, conversationId } = chat()
    await send(url, { isScheduledTask: true })
    slow.resolve()
    await until(() => taskNotices.length > 0)
    expect(taskNotices).toEqual([[conversationId, NOTE]])
  })
})

describe('ChatService ACP dispatch', () => {
  it('streams an ACP target without resolving an LLM provider', async () => {
    const fixture = deps()
    const response = await fixture.service.processMessage(
      {
        target: { type: 'claude', agentId: AGENT_ID },
        conversationId: crypto.randomUUID(),
        message: 'inspect the page',
        isScheduledTask: false,
        mode: 'agent',
        origin: 'sidepanel',
        userWorkingDir: '/request/workspace',
      },
      new AbortController().signal,
    )

    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toContain('text/event-stream')
    expect(await response.text()).toContain('"delta":"done"')
    expect(fixture.calls).toHaveLength(1)
    expect(fixture.calls[0]?.agent).toMatchObject({
      id: AGENT_ID,
      type: 'claude',
      workingDirectory: '/request/workspace',
    })
    const userText = fixture.calls[0]?.messages
      .at(-1)
      ?.parts.find((part) => part.type === 'text')
    expect(userText).toMatchObject({
      type: 'text',
      text: '<USER_QUERY>\ninspect the page\n</USER_QUERY>',
    })
  })

  it('persists an ACP display copy on finish', async () => {
    const fixture = deps()
    const conversationId = crypto.randomUUID()
    await fixture.service.processMessage(
      {
        target: { type: 'claude', agentId: AGENT_ID },
        conversationId,
        message: 'inspect the page',
        isScheduledTask: false,
        mode: 'agent',
        origin: 'sidepanel',
      },
      new AbortController().signal,
    )

    const saved = fixture.conversationStore.save.mock.calls.at(-1)?.[0] as
      | {
          id: string
          targetType: string
          agentId?: string
          messages: unknown[]
        }
      | undefined
    expect(saved?.id).toBe(conversationId)
    expect(saved?.targetType).toBe('claude')
    expect(saved?.agentId).toBe(AGENT_ID)
    expect(
      (saved?.messages as Array<{ role: string }> | undefined)?.some(
        (message) => message.role === 'assistant',
      ),
    ).toBe(true)
  })

  it('keeps an incognito ACP turn out of SQLite', async () => {
    const fixture = deps()
    await fixture.service.processMessage(
      {
        target: { type: 'claude', agentId: AGENT_ID },
        conversationId: crypto.randomUUID(),
        message: 'do not remember this',
        persist: false,
        isScheduledTask: false,
        mode: 'agent',
        origin: 'sidepanel',
      },
      new AbortController().signal,
    )

    // The finished turn still updates the live panel history, but an
    // incognito conversation must not appear in the persisted list.
    expect(fixture.conversationStore.save).not.toHaveBeenCalled()
    // Nor in the runtime's own session record, which holds the whole chat.
    expect(fixture.calls[0]?.persist).toBe(false)
  })

  it('removes the scratch files of an incognito chat but not of a saved one', async () => {
    const previous = process.env.ROO_DIR
    const dir = mkdtempSync(join(tmpdir(), 'roo-sandbox-cleanup-'))
    process.env.ROO_DIR = dir
    try {
      const fixture = deps()
      const request = (conversationId: string, persist?: boolean) => ({
        target: { type: 'claude' as const, agentId: AGENT_ID },
        conversationId,
        message: 'hello',
        ...(persist !== undefined && { persist }),
        isScheduledTask: false,
        mode: 'agent' as const,
        origin: 'sidepanel' as const,
      })

      const incognito = crypto.randomUUID()
      const incognitoPath = await ensureSandboxWorkspace(incognito)
      writeFileSync(join(incognitoPath, 'notes.txt'), 'private notes')
      await fixture.service.processMessage(
        request(incognito, false),
        new AbortController().signal,
      )
      await fixture.service.deleteSession(incognito)
      expect(existsSync(incognitoPath)).toBe(false)

      const saved = crypto.randomUUID()
      const savedPath = await ensureSandboxWorkspace(saved)
      await fixture.service.processMessage(
        request(saved),
        new AbortController().signal,
      )
      // A new chat in the panel leaves the saved chat in History and its files.
      await fixture.service.deleteSession(saved)
      expect(existsSync(savedPath)).toBe(true)
      // Its files go with its row (conversations route), not before: a row
      // that cannot be deleted would stay without them.
      await fixture.service.deleteConversation(saved)
      expect(existsSync(savedPath)).toBe(true)

      // A saved chat that went on in an incognito window is still in History.
      const both = crypto.randomUUID()
      const bothPath = await ensureSandboxWorkspace(both)
      await fixture.service.processMessage(
        request(both, false),
        new AbortController().signal,
      )
      fixture.conversationStore.get.mockResolvedValueOnce({ id: both } as never)
      await fixture.service.deleteSession(both)
      expect(existsSync(bothPath)).toBe(true)
    } finally {
      if (previous === undefined) delete process.env.ROO_DIR
      else process.env.ROO_DIR = previous
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('lets the runtime save the session of a chat but not of a scheduled run', async () => {
    const fixture = deps()
    for (const isScheduledTask of [false, true]) {
      await fixture.service.processMessage(
        {
          target: { type: 'claude', agentId: AGENT_ID },
          conversationId: crypto.randomUUID(),
          message: 'keep this',
          isScheduledTask,
          mode: 'agent',
          origin: 'sidepanel',
        },
        new AbortController().signal,
      )
    }

    expect(fixture.calls.map((call) => call.persist)).toEqual([true, false])
  })

  it('warms an incognito chat without saving its session', async () => {
    const fixture = deps()
    await fixture.service.warmAcp({
      target: { type: 'claude', agentId: AGENT_ID },
      conversationId: crypto.randomUUID(),
      mode: 'agent',
      persist: false,
    })

    expect(fixture.warmCalls[0]?.persist).toBe(false)
  })

  it('ignores a stored display copy that belongs to a different agent', async () => {
    const fixture = deps()
    fixture.conversationStore.get.mockImplementation(async () => ({
      id: 'shared',
      messages: [
        {
          id: 'foreign',
          role: 'user',
          parts: [{ type: 'text', text: 'other agent secret' }],
        },
      ],
      targetType: 'claude',
      agentId: 'a-different-agent',
      lastMessagedAt: 1,
      createdAt: 1,
      updatedAt: 1,
    }))

    await fixture.service.processMessage(
      {
        target: { type: 'claude', agentId: AGENT_ID },
        conversationId: crypto.randomUUID(),
        message: 'my message',
        isScheduledTask: false,
        mode: 'agent',
        origin: 'sidepanel',
      },
      new AbortController().signal,
    )

    // The foreign history must not reach the runtime; only the current turn.
    const sent = fixture.calls[0]?.messages ?? []
    expect(sent).toHaveLength(1)
    expect(JSON.stringify(sent)).not.toContain('other agent secret')
  })

  it('rejects a target whose stored agent has a different adapter type', async () => {
    const fixture = deps({ agent: acpAgent('codex') })
    const response = await fixture.service.processMessage(
      {
        target: { type: 'claude', agentId: AGENT_ID },
        conversationId: crypto.randomUUID(),
        message: 'hello',
        isScheduledTask: false,
        mode: 'agent',
        origin: 'sidepanel',
      },
      new AbortController().signal,
    )

    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({ error: 'Agent type mismatch' })
    expect(fixture.calls).toHaveLength(0)
  })

  it('discards the ACP session when its conversation is deleted', async () => {
    const fixture = deps()
    const conversationId = crypto.randomUUID()
    await fixture.service.processMessage(
      {
        target: { type: 'claude', agentId: AGENT_ID },
        conversationId,
        message: 'hello',
        isScheduledTask: false,
        mode: 'agent',
        origin: 'sidepanel',
      },
      new AbortController().signal,
    )

    expect(fixture.service.isAcpSession(conversationId)).toBe(true)
    expect(await fixture.service.deleteSession(conversationId)).toEqual({
      deleted: true,
      sessionCount: 0,
    })
    expect(fixture.close).toHaveBeenCalledWith(AGENT_ID, conversationId, {
      discardPersistentState: true,
    })
    expect(fixture.service.isAcpSession(conversationId)).toBe(false)
  })

  it('finishes the cleanup for a CLI without session/close', async () => {
    const fixture = deps()
    fixture.close.mockImplementation(async () => {
      throw new Error('Agent does not support session/close')
    })
    const conversationId = crypto.randomUUID()
    await fixture.service.processMessage(
      {
        target: { type: 'claude', agentId: AGENT_ID },
        conversationId,
        message: 'hello',
        isScheduledTask: false,
        mode: 'agent',
        origin: 'sidepanel',
      },
      new AbortController().signal,
    )

    expect(await fixture.service.deleteSession(conversationId)).toEqual({
      deleted: true,
      sessionCount: 0,
    })
    expect(fixture.service.isAcpSession(conversationId)).toBe(false)
    expect(fixture.leases.every((lease) => lease.revoked)).toBe(true)
  })

  it('ends the agent of a chat that is deleted before its first message', async () => {
    const fixture = deps()
    const conversationId = crypto.randomUUID()
    await fixture.service.warmAcp({
      target: { type: 'claude', agentId: AGENT_ID },
      conversationId,
      mode: 'agent',
    })

    expect(fixture.service.isAcpSession(conversationId)).toBe(true)
    await expect(
      fixture.service.deleteSession(conversationId),
    ).resolves.toMatchObject({ deleted: true })

    expect(fixture.close).toHaveBeenCalledTimes(1)
    expect(fixture.close).toHaveBeenCalledWith(AGENT_ID, conversationId, {
      discardPersistentState: true,
    })
    expect(fixture.leases.every((lease) => lease.revoked)).toBe(true)
    expect(fixture.service.isAcpSession(conversationId)).toBe(false)
  })

  it('ends every agent that was picked in a deleted chat', async () => {
    const fixture = deps()
    const conversationId = crypto.randomUUID()
    await fixture.service.warmAcp({
      target: { type: 'claude', agentId: AGENT_ID },
      conversationId,
      mode: 'agent',
    })
    await fixture.service.processMessage(
      {
        target: { type: 'claude', agentId: OTHER_AGENT_ID },
        conversationId,
        message: 'first message',
        isScheduledTask: false,
        mode: 'agent',
        origin: 'sidepanel',
      },
      new AbortController().signal,
    )

    // An agent may not support forgetting a session; the other still ends.
    fixture.close.mockImplementationOnce(async () => {
      throw new Error('Agent does not support session/close')
    })
    await expect(
      fixture.service.deleteSession(conversationId),
    ).resolves.toMatchObject({ deleted: true })

    expect(fixture.leases.every((lease) => lease.revoked)).toBe(true)
    expect(fixture.close).toHaveBeenCalledTimes(2)
    for (const agentId of [AGENT_ID, OTHER_AGENT_ID]) {
      expect(fixture.close).toHaveBeenCalledWith(agentId, conversationId, {
        discardPersistentState: true,
      })
    }
  })

  it('does not start an agent for a chat deleted while it was looked up', async () => {
    const fixture = deps()
    const conversationId = crypto.randomUUID()
    let deleted: Promise<unknown> | undefined
    fixture.resolveTabIds.mockImplementationOnce(async () => {
      deleted = fixture.service.deleteSession(conversationId)
      await deleted
      return new Map<number, number>()
    })
    await fixture.service.warmAcp({
      target: { type: 'claude', agentId: AGENT_ID },
      conversationId,
      mode: 'agent',
      browserContext: { activeTab: { id: 1 } },
    })

    expect(deleted).toBeDefined()
    expect(fixture.warmCalls).toHaveLength(0)
    expect(fixture.leases).toHaveLength(0)
  })

  it('does not start an agent for a chat deleted while its agent is read', async () => {
    const fixture = deps()
    const conversationId = crypto.randomUUID()
    fixture.getAgent.mockImplementationOnce(async () => {
      await fixture.service.deleteSession(conversationId)
      return acpAgent()
    })
    await fixture.service.warmAcp({
      target: { type: 'claude', agentId: AGENT_ID },
      conversationId,
      mode: 'agent',
    })

    expect(fixture.warmCalls).toHaveLength(0)
    expect(fixture.leases).toHaveLength(0)
    expect(fixture.service.isAcpSession(conversationId)).toBe(false)
  })

  it('does not count an agent that cannot be warmed as part of the chat', async () => {
    const fixture = deps({ agent: null })
    const conversationId = crypto.randomUUID()
    await fixture.service.warmAcp({
      target: { type: 'claude', agentId: AGENT_ID },
      conversationId,
      mode: 'agent',
    })

    expect(fixture.service.isAcpSession(conversationId)).toBe(false)
  })

  it('returns conflict when the ACP conversation is already running', async () => {
    const fixture = deps({ streamError: new AcpAgentSessionBusyError() })
    const response = await fixture.service.processMessage(
      {
        target: { type: 'claude', agentId: AGENT_ID },
        conversationId: crypto.randomUUID(),
        message: 'hello',
        isScheduledTask: false,
        mode: 'agent',
        origin: 'sidepanel',
      },
      new AbortController().signal,
    )

    expect(response.status).toBe(409)
    expect(await response.json()).toEqual({
      error: 'An agent turn is already running',
    })
  })

  it('keeps the message of a turn when ACP preparation fails', async () => {
    const fixture = deps({
      firstStreamError: new AcpAgentPreparationError(),
    })
    const conversationId = crypto.randomUUID()
    const abortSignal = new AbortController().signal

    const failedResponse = await fixture.service.processMessage(
      {
        target: { type: 'claude', agentId: AGENT_ID },
        conversationId,
        message: 'failed turn',
        isScheduledTask: false,
        mode: 'agent',
        origin: 'sidepanel',
      },
      abortSignal,
    )
    expect(await failedResponse.text()).toContain('The agent could not start.')

    const retryResponse = await fixture.service.processMessage(
      {
        target: { type: 'claude', agentId: AGENT_ID },
        conversationId,
        message: 'retry turn',
        isScheduledTask: false,
        mode: 'agent',
        origin: 'sidepanel',
      },
      abortSignal,
    )
    expect(await retryResponse.text()).toContain('"delta":"done"')
    expect(fixture.calls).toHaveLength(1)
    expect(fixture.calls[0]?.messages).toHaveLength(2)
    expect(fixture.calls[0]?.messages[0]?.parts).toContainEqual({
      type: 'text',
      text: 'failed turn',
    })
    expect(fixture.calls[0]?.messages[1]?.parts).toContainEqual({
      type: 'text',
      text: '<USER_QUERY>\nretry turn\n</USER_QUERY>',
    })
  })

  it('reuses one browser tool lease when only the browser context changes', async () => {
    const fixture = deps()
    const conversationId = crypto.randomUUID()
    const request = {
      target: { type: 'claude' as const, agentId: AGENT_ID },
      conversationId,
      isScheduledTask: false,
      mode: 'agent' as const,
      origin: 'sidepanel' as const,
    }

    const first = await fixture.service.processMessage(
      {
        ...request,
        message: 'first message',
        browserContext: {
          windowId: 1,
          activeTab: { id: 10, url: 'https://first.test/', title: 'First' },
        },
      },
      new AbortController().signal,
    )
    expect(await first.text()).toContain('"delta":"done"')

    const second = await fixture.service.processMessage(
      {
        ...request,
        message: 'second message',
        browserContext: {
          windowId: 2,
          activeTab: { id: 20, url: 'https://second.test/', title: 'Second' },
        },
      },
      new AbortController().signal,
    )
    expect(await second.text()).toContain('"delta":"done"')

    expect(fixture.leases).toHaveLength(1)
    expect(fixture.leases[0]?.revoked).toBe(false)
    expect(fixture.leases[0]?.contextUpdates).toHaveLength(1)
    expect(fixture.leases[0]?.contextUpdates[0]).toMatchObject({
      windowId: 2,
      activeTab: { id: 20, url: 'https://second.test/', title: 'Second' },
    })
    expect(fixture.calls).toHaveLength(2)
    expect(fixture.calls[0]?.browserToolLeaseToken).toBe(
      fixture.calls[1]?.browserToolLeaseToken,
    )
  })

  it('tells the browser tools the access mode and folder of each turn', async () => {
    const fixture = deps()
    const conversationId = crypto.randomUUID()
    for (const turn of [
      { accessMode: 'full' as const, userWorkingDir: '/request/workspace' },
      { accessMode: 'auto' as const },
      { accessMode: 'auto' as const, userWorkingDir: '~/project' },
    ]) {
      const response = await fixture.service.processMessage(
        {
          target: { type: 'claude', agentId: AGENT_ID },
          conversationId,
          message: 'inspect the page',
          isScheduledTask: false,
          mode: 'agent',
          origin: 'sidepanel',
          ...turn,
        },
        new AbortController().signal,
      )
      await response.text()
    }
    expect(fixture.leases).toHaveLength(1)
    expect(fixture.leases[0]?.pageRules).toEqual([
      ['full', '/request/workspace'],
      ['auto', '/agent/default'],
      ['auto', join(homedir(), 'project')],
    ])
  })

  it('keeps one full-access lease when an old client sends legacy mode chat', async () => {
    const fixture = deps()
    const conversationId = crypto.randomUUID()
    const request = {
      target: { type: 'claude' as const, agentId: AGENT_ID },
      conversationId,
      isScheduledTask: false,
      origin: 'sidepanel' as const,
    }

    const first = await fixture.service.processMessage(
      { ...request, message: 'agent turn', mode: 'agent' },
      new AbortController().signal,
    )
    expect(await first.text()).toContain('"delta":"done"')

    const second = await fixture.service.processMessage(
      { ...request, message: 'chat turn', mode: 'chat' },
      new AbortController().signal,
    )
    expect(await second.text()).toContain('"delta":"done"')

    // One mode: `chat` is accepted but neither narrows the catalogue nor
    // re-mints the capability (which would restart the ACP process).
    expect(fixture.leases).toHaveLength(1)
    expect(fixture.leases[0]?.revoked).toBe(false)
    expect(fixture.leases[0]?.readOnly).toBe(false)
    expect(fixture.calls[0]?.readOnly).toBe(false)
    expect(fixture.calls[1]?.readOnly).toBe(false)
    expect(fixture.calls[1]?.browserToolLeaseToken).toBe(
      fixture.calls[0]?.browserToolLeaseToken,
    )
  })

  it('prewarms with the policy and lease the first turn will use', async () => {
    const fixture = deps()
    const conversationId = crypto.randomUUID()

    await fixture.service.warmAcp({
      target: { type: 'claude', agentId: AGENT_ID },
      conversationId,
      mode: 'agent',
      modelId: 'claude-opus-4-1',
      userWorkingDir: '/request/workspace',
      browserContext: {
        windowId: 1,
        activeTab: { id: 10, url: 'https://first.test/', title: 'First' },
      },
    })

    expect(fixture.warmCalls).toHaveLength(1)
    expect(fixture.warmCalls[0]).toMatchObject({
      agent: {
        id: AGENT_ID,
        type: 'claude',
        modelId: 'claude-opus-4-1',
        workingDirectory: '/request/workspace',
      },
      conversationId,
      readOnly: false,
      browserToolLeaseToken: fixture.leases[0]?.token,
    })

    // The turn finds the lease the warm minted and keeps it, so the warmed
    // process already holds the capability token the turn will present.
    await fixture.service.processMessage(
      {
        target: { type: 'claude', agentId: AGENT_ID },
        conversationId,
        message: 'first message',
        isScheduledTask: false,
        mode: 'agent',
        origin: 'sidepanel',
        modelId: 'claude-opus-4-1',
        userWorkingDir: '/request/workspace',
        browserContext: { windowId: 2 },
      },
      new AbortController().signal,
    )

    expect(fixture.leases).toHaveLength(1)
    expect(fixture.calls[0]?.browserToolLeaseToken).toBe(
      fixture.leases[0]?.token,
    )
  })

  it('keeps the tools of an agent picked again after trying another one', async () => {
    const fixture = deps()
    const conversationId = crypto.randomUUID()
    for (const agentId of [AGENT_ID, OTHER_AGENT_ID, AGENT_ID]) {
      await fixture.service.warmAcp({
        target: { type: 'claude', agentId },
        conversationId,
        mode: 'agent',
      })
    }

    // The runtime keeps the first agent's process, which only knows the token
    // it was started with, so that token must still work.
    const startedWith = fixture.warmCalls[0]?.browserToolLeaseToken
    expect(
      fixture.leases.find((lease) => lease.token === startedWith)?.revoked,
    ).toBe(false)

    await fixture.service.processMessage(
      {
        target: { type: 'claude', agentId: AGENT_ID },
        conversationId,
        message: 'first message',
        isScheduledTask: false,
        mode: 'agent',
        origin: 'sidepanel',
      },
      new AbortController().signal,
    )
    expect(fixture.calls[0]?.browserToolLeaseToken).toBe(startedWith as string)

    await fixture.service.deleteSession(conversationId)
    expect(fixture.leases.every((lease) => lease.revoked)).toBe(true)
  })

  it('does not prewarm when the agent definition is missing', async () => {
    const fixture = deps({ agent: null })

    await fixture.service.warmAcp({
      target: { type: 'claude', agentId: AGENT_ID },
      conversationId: crypto.randomUUID(),
      mode: 'agent',
    })

    expect(fixture.warmCalls).toHaveLength(0)
    expect(fixture.leases).toHaveLength(0)
  })
})

function chunks(parts: UIMessageChunk[]): ReadableStream<UIMessageChunk> {
  return new ReadableStream({
    start(controller) {
      for (const part of parts) controller.enqueue(part)
      controller.close()
    },
  })
}

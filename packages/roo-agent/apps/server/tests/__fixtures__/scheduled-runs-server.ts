/**
 * The real schedule and chat-stream routes over a temporary database, with a
 * stand-in for the agent: POST /chat starts a run that ends when a test says.
 * Started by apps/app/tests/scheduled-tasks-profiles.test.ts, which opens
 * browser profiles against it. Usage: bun scheduled-runs-server.ts <dbPath>
 */

import { NOBODY_ANSWERED_TEXT } from '@roo/shared/constants/tool-results'
import type { UIMessageChunk } from 'ai'
import { createUIMessageStreamResponse } from 'ai'
import { Hono } from 'hono'
import { createAskUserRoutes } from '../../src/api/routes/ask-user'
import { createChatRoutes } from '../../src/api/routes/chat'
import { createScheduledJobRunRoutes } from '../../src/api/routes/scheduled-job-runs'
import { createScheduledJobRoutes } from '../../src/api/routes/scheduled-jobs'
import { ConversationRuns } from '../../src/api/services/conversation-runs'
import type { Env } from '../../src/api/types'
import { askUserBroker } from '../../src/lib/ask-user/ask-user-broker'
import { getDb, initializeDb } from '../../src/lib/db'
import { scheduledJobs } from '../../src/lib/db/schema'
import { runAnswer } from '../../src/lib/schedules/run-answer'
import { RunClaims } from '../../src/lib/schedules/run-claims'
import { runNoticeWriter } from '../../src/lib/schedules/run-notices'
import { dbScheduledJobRunStore } from '../../src/lib/schedules/run-store'
import { dbScheduledJobStore } from '../../src/lib/schedules/schedule-store'

initializeDb({ dbPath: process.argv[2] ?? '' })

// Past the wait for profiles that open together with the browser.
let clock = 0
const claims = new RunClaims({
  jobs: dbScheduledJobStore,
  runs: dbScheduledJobRunStore,
  chatAnswer: (conversationId) =>
    runAnswer(conversationRuns.completedChunks(conversationId) ?? []),
  chatStatus: (conversationId) =>
    conversationRuns.getSnapshot(conversationId)?.status,
  endChat: async (conversationId) => (await endRun?.(conversationId)) ?? false,
  now: () => Date.now() + clock,
  reconnectGraceMs: 300,
})
clock = 60_000
let connections = 0
let endRun: ((conversationId: string) => Promise<boolean>) | undefined

const conversationRuns = new ConversationRuns({
  panelAssignmentsHeartbeatMs: 100,
})
const tellTask = runNoticeWriter(conversationRuns)
const chats: Array<{
  conversationId: string
  apps: string[]
  accessMode?: string
}> = []
/** Chats whose agent was told to end its work. */
const endedChats: string[] = []
const agents = new Map<
  string,
  ReadableStreamDefaultController<UIMessageChunk>
>()

const app = new Hono<Env>()
app.route('/scheduled-jobs', createScheduledJobRoutes({ claims }))
app.route('/scheduled-job-runs', createScheduledJobRunRoutes({ claims }))
app.route(
  '/ask-user',
  createAskUserRoutes({
    scheduledRunOf: (conversationId) => claims.runIdOfChat(conversationId),
  }),
)

let chatDelayMs = 0
app.post('/chat', async (c) => {
  await Bun.sleep(chatDelayMs)
  const body = await c.req.json()
  const { conversationId } = body
  chats.push({
    conversationId,
    apps: body.browserContext?.enabledMcpServers ?? [],
    accessMode: body.accessMode,
  })
  await conversationRuns.start({
    conversationId,
    messages: [],
    panelsVisible: false,
    onNotice: (markdown) => tellTask(conversationId, markdown),
    createStream: async (signal) => {
      signal.addEventListener('abort', () => endedChats.push(conversationId))
      return new ReadableStream<UIMessageChunk>({
        start: (controller) => {
          agents.set(conversationId, controller)
        },
      })
    },
  })
  return createUIMessageStreamResponse({
    stream: conversationRuns.subscribe(conversationId),
  })
})
app.route(
  '/chat',
  createChatRoutes({
    browser: {} as never,
    browserMcp: {} as never,
    serverPort: 0,
    conversationRuns,
    registerRunEnd: (end) => {
      endRun = end
    },
    scheduledRunClaims: {
      connect: (worker) => {
        connections++
        return claims.connect(worker)
      },
    },
  }),
)
app.get('/test/connections', (c) => c.json(connections))
app.get('/test/chats', (c) => c.json(chats))
app.get('/test/ended-chats', (c) => c.json(endedChats))
/** Holds back a chat, as when it is still on its way to the agent. */
app.post('/test/delay-chats', async (c) => {
  chatDelayMs = (await c.req.json()).ms
  return c.json({ ok: true })
})
app.post('/test/end', async (c) => {
  const { conversationId, error } = await c.req.json()
  const agent = agents.get(conversationId)
  if (error) {
    agent?.enqueue({ type: 'error', errorText: error })
  } else {
    agent?.enqueue({ type: 'text-start', id: 't' })
    agent?.enqueue({ type: 'text-delta', id: 't', delta: 'the report' })
    agent?.enqueue({ type: 'finish', finishReason: 'stop' })
  }
  agent?.close()
  return c.json({ ok: true })
})
app.post('/test/ask', async (c) => {
  const { conversationId, question } = await c.req.json()
  const { answer } = askUserBroker.ask({
    conversationId,
    kind: 'question',
    question,
  })
  answer.catch(() => {})
  return c.json({ ok: true })
})
app.post('/test/nobody-answers', async (c) => {
  const { conversationId } = await c.req.json()
  await conversationRuns.stop(conversationId, NOBODY_ANSWERED_TEXT)
  return c.json({ ok: true })
})
/** Roo tells about a download, the way chat-service.ts does it. */
app.post('/test/notice', async (c) => {
  const { conversationId, markdown } = await c.req.json()
  if (!conversationRuns.activeRun(conversationId)?.tellUser(markdown)) {
    tellTask(conversationId, markdown)
  }
  return c.json({ ok: true })
})
app.post('/test/advance', async (c) => {
  clock += (await c.req.json()).minutes * 60_000
  return c.json({ ok: true })
})

/** Makes every task look as if it was set up two days ago. */
app.post('/test/backdate', async (c) => {
  const updatedAt = Date.now() - 2 * 24 * 60 * 60_000
  await getDb().update(scheduledJobs).set({ updatedAt })
  return c.json({ ok: true })
})

const server = Bun.serve({
  port: 0,
  hostname: '127.0.0.1',
  idleTimeout: 0,
  fetch: (request, bun) => app.fetch(request, { server: bun }),
})
process.send?.({ port: server.port })

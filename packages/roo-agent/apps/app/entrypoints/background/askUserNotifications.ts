import { storage } from '@wxt-dev/storage'
import { EventSourceParserStream } from 'eventsource-parser/stream'
import {
  conversationPanelViewsStorage,
  requestedConversationStorage,
} from '@/lib/browser/conversationPanelStorage'
import { getAgentServerUrl } from '@/lib/browser/helpers'
import { streamFetch } from '@/lib/browser/streamFetch'
import { stallGuard, watchActivity } from '@/lib/browser/streamKeepalive'
import { isSidePanelOpen, openSidePanel } from '@/lib/browser/toggleSidePanel'
import { logError } from '@/lib/log-error'
import {
  type AskUserRequest,
  answerQuestion,
  listPendingQuestions,
} from '@/modules/ask-user/ask-user.api'
import {
  newQuestions,
  notificationButtons,
  notificationFor,
  revealQuestion,
} from '@/modules/ask-user/ask-user.helpers'
import { pendingQuestionsStorage } from '@/modules/ask-user/pending-questions.storage'

/**
 * Desktop notifications for `ask_user` questions, so a paused run is noticed
 * even when the side panel is closed or the user is in another app.
 *
 * The background holds one server-sent stream (GET /ask-user/events) that
 * carries the full list of open questions on every change. A question not
 * announced before raises a notification; one that disappears (answered in
 * the panel or on the phone, or withdrawn by Stop) clears it. Announced ids
 * live in session storage so a restarted worker does not repeat itself.
 *
 * Chrome stops an idle extension worker after about 30 s, and bytes on a
 * fetch do not count as activity: the stream died with the worker and came
 * back only on the next alarm, so a question asked in between raised nothing.
 * Every chunk (the server pings every 10 s) now makes a cheap extension API
 * call, which keeps the worker running while the stream is up; a stream that
 * goes quiet is aborted and reconnected. The one-minute alarm remains the
 * fallback for a worker that was stopped anyway.
 *
 * Clicking a notification brings the conversation's tab to the front and
 * opens its side panel, where the question card is. When that tab is closed,
 * or never existed (a scheduled task), the conversation opens in the panel of
 * the tab the user is on.
 */

const NOTIFICATION_PREFIX = 'ask-user:'
const KEEPALIVE_ALARM = 'ask-user-events-keepalive'
const MAX_BACKOFF_MS = 10_000
/** Three missed server pings: the stream is dead even if the socket is not. */
const STALL_MS = 35_000
const MAX_REMEMBERED = 200
const ICON_PATH = '/icon/128.png'

const announcedStorage = storage.defineItem<string[]>(
  'session:ask-user-announced',
  { fallback: [] },
)

let streaming = false

/** `ask-user:<requestId>|<conversationId>|<tabId>`: what a click needs. */
function notificationId(request: AskUserRequest): string {
  return `${NOTIFICATION_PREFIX}${request.id}|${request.conversationId ?? ''}|${request.page?.tabId ?? ''}`
}

function parseNotificationId(id: string) {
  if (!id.startsWith(NOTIFICATION_PREFIX)) return null
  const [requestId, conversationId, tabId] = id
    .slice(NOTIFICATION_PREFIX.length)
    .split('|')
  return {
    requestId,
    conversationId: conversationId || undefined,
    tabId: tabId ? Number(tabId) : undefined,
  }
}

async function applySnapshot(requests: AskUserRequest[]): Promise<void> {
  // Panels already open follow the same list, including a question answered
  // elsewhere or one from an agent without a chat.
  await pendingQuestionsStorage()
    .setValue(requests)
    .catch(() => undefined)
  const announced = await announcedStorage.getValue()
  const fresh = newQuestions(requests, new Set(announced))
  for (const request of fresh) {
    const { title, message } = notificationFor(request)
    const buttons = notificationButtons(request).map(({ title }) => ({
      title,
    }))
    await chrome.notifications.create(notificationId(request), {
      type: 'basic',
      iconUrl: chrome.runtime.getURL(ICON_PATH),
      title,
      message,
      priority: 2,
      requireInteraction: true,
      ...(buttons.length > 0 && { buttons }),
    })
  }
  const open = new Set(requests.map((request) => request.id))
  const shown = await chrome.notifications.getAll()
  for (const id of Object.keys(shown)) {
    const parsed = parseNotificationId(id)
    if (parsed && !open.has(parsed.requestId)) {
      await chrome.notifications.clear(id)
    }
  }
  if (fresh.length > 0) {
    await announcedStorage.setValue(
      [...announced, ...fresh.map((request) => request.id)].slice(
        -MAX_REMEMBERED,
      ),
    )
  }
}

/** Any extension API call resets the worker's idle timer. */
function keepWorkerAlive(): void {
  void chrome.runtime.getPlatformInfo().catch(() => undefined)
}

async function readStream(baseUrl: string): Promise<void> {
  const abort = new AbortController()
  const guard = stallGuard(abort, STALL_MS)
  try {
    const response = await streamFetch(`${baseUrl}/ask-user/events`, {
      headers: { accept: 'text/event-stream' },
      cache: 'no-store',
      signal: abort.signal,
    })
    if (!response.ok || !response.body) {
      throw new Error(`ask-user events failed (${response.status})`)
    }
    const events = response.body
      .pipeThrough(new TextDecoderStream())
      .pipeThrough(
        watchActivity<string>(() => {
          guard.touch()
          keepWorkerAlive()
        }),
      )
      .pipeThrough(new EventSourceParserStream())
    for await (const event of events) {
      try {
        const payload = JSON.parse(event.data) as {
          requests?: AskUserRequest[]
        }
        await applySnapshot(payload.requests ?? [])
      } catch (error) {
        logError(error, {
          message: 'Could not apply ask_user notification snapshot',
        })
      }
    }
  } finally {
    guard.stop()
  }
}

async function streamLoop(): Promise<void> {
  if (streaming) return
  streaming = true
  let backoff = 2_000
  try {
    for (;;) {
      try {
        await readStream(await getAgentServerUrl())
        backoff = 2_000
      } catch (error) {
        // The server is often not up right after browser start; a network
        // TypeError is expected then and only retried, as is a stall abort.
        if (!(error instanceof TypeError) && !abortedStall(error)) {
          logError(error, { message: 'ask_user notification stream failed' })
        }
      }
      await new Promise((resolve) => setTimeout(resolve, backoff))
      backoff = Math.min(backoff * 2, MAX_BACKOFF_MS)
    }
  } finally {
    streaming = false
  }
}

function abortedStall(error: unknown): boolean {
  return error instanceof Error && error.message.startsWith('No data for')
}

async function openQuestion(id: string): Promise<void> {
  const parsed = parseNotificationId(id)
  if (!parsed) return
  void chrome.notifications.clear(id)
  const views = await conversationPanelViewsStorage
    .getValue()
    .catch(() => undefined)
  const panelTab = parsed.conversationId
    ? Object.values(views ?? {}).find(
        (view) => view.conversationId === parsed.conversationId,
      )?.tabId
    : undefined
  try {
    await revealQuestion([panelTab, parsed.tabId], {
      getTab: (tabId) => chrome.tabs.get(tabId),
      activeTab: async () =>
        (await chrome.tabs.query({ active: true, lastFocusedWindow: true }))[0],
      activateTab: async (tabId) => {
        await chrome.tabs.update(tabId, { active: true })
      },
      focusWindow: async (windowId) => {
        await chrome.windows.update(windowId, { focused: true })
      },
      openPanel: async (target) => {
        // A closed panel shows its tab's conversation by itself when it opens.
        // Any other has to be told, or the question's card stays hidden.
        if (
          parsed.conversationId &&
          (target.tabId !== panelTab ||
            (await isSidePanelOpen(target.tabId).catch(() => true)))
        ) {
          await requestedConversationStorage.setValue({
            tabId: target.tabId,
            conversationId: parsed.conversationId,
            at: Date.now(),
          })
        }
        await openSidePanel(target)
      },
    })
  } catch (error) {
    logError(error, { message: 'Could not open the side panel for a question' })
  }
}

/** A notification button answers a yes/no or two-choice question directly. */
async function answerFromButton(id: string, index: number): Promise<void> {
  const parsed = parseNotificationId(id)
  if (!parsed) return
  try {
    const pending = await listPendingQuestions(await getAgentServerUrl())
    const request = pending.find((item) => item.id === parsed.requestId)
    const answer = request && notificationButtons(request)[index]?.answer
    if (!answer) {
      // "Open", or already answered elsewhere: show where it is.
      await openQuestion(id)
      return
    }
    await answerQuestion(parsed.requestId, answer)
    void chrome.notifications.clear(id)
  } catch (error) {
    logError(error, {
      message: 'Could not answer a question from its notification',
    })
    await openQuestion(id)
  }
}

export function askUserNotifications(): void {
  chrome.notifications.onClicked.addListener((id) => {
    if (id.startsWith(NOTIFICATION_PREFIX)) void openQuestion(id)
  })
  chrome.notifications.onButtonClicked.addListener((id, index) => {
    if (id.startsWith(NOTIFICATION_PREFIX)) void answerFromButton(id, index)
  })
  // Development builds only: lets a headless test press a notification.
  if (import.meta.env.MODE !== 'production') {
    ;(globalThis as { rooAskUserTest?: unknown }).rooAskUserTest = {
      click: openQuestion,
      press: answerFromButton,
    }
  }
  chrome.alarms.onAlarm.addListener((alarm) => {
    if (alarm.name === KEEPALIVE_ALARM) void streamLoop()
  })
  void chrome.alarms.get(KEEPALIVE_ALARM).then((existing) => {
    if (!existing) {
      void chrome.alarms.create(KEEPALIVE_ALARM, { periodInMinutes: 1 })
    }
  })
  void streamLoop()
}

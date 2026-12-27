import { storage } from '@wxt-dev/storage'
import type {
  ConversationExecutionHistory,
  ExecutionHistoryByConversation,
  ExecutionTaskRecord,
} from './types'

/**
 * Older versions kept every conversation in this single object and rewrote it
 * whole on every save. Each conversation now has its own key; this key is read
 * only to move its entries over, one conversation at a time.
 */
const LEGACY_EXECUTION_HISTORY_KEY = 'local:executionHistoryByConversation'
const EXECUTION_HISTORY_KEY_PREFIX = 'local:executionHistory:'

type LegacyTask = ExecutionTaskRecord & { responseText?: string }

export function executionHistoryStorageKey(
  conversationId: string,
): `local:${string}` {
  return `${EXECUTION_HISTORY_KEY_PREFIX}${conversationId}`
}

function withoutAnswerText(task: ExecutionTaskRecord): ExecutionTaskRecord {
  const { responseText: _answerText, ...rest } = task as LegacyTask
  return rest
}

function withoutAnswerTexts(
  history: ConversationExecutionHistory,
): ConversationExecutionHistory {
  const tasks = history.tasks.map(withoutAnswerText)
  return { ...history, tasks }
}

function upsertTaskInHistory(
  history: ConversationExecutionHistory,
  task: ExecutionTaskRecord,
): ConversationExecutionHistory {
  const existingIndex = history.tasks.findIndex((item) => item.id === task.id)
  if (existingIndex === -1) {
    return {
      ...history,
      updatedAt: Date.now(),
      tasks: [...history.tasks, task],
    }
  }

  const nextTasks = [...history.tasks]
  nextTasks[existingIndex] = task
  return {
    ...history,
    updatedAt: Date.now(),
    tasks: nextTasks,
  }
}

function createConversationHistory(
  conversationId: string,
): ConversationExecutionHistory {
  return {
    conversationId,
    updatedAt: Date.now(),
    tasks: [],
  }
}

let legacyQueue: Promise<void> = Promise.resolve()

function withLegacyLock<T>(work: () => Promise<T>): Promise<T> {
  const run = legacyQueue.then(work, work)
  legacyQueue = run.then(
    () => undefined,
    () => undefined,
  )
  return run
}

async function moveLegacyConversation(
  conversationId: string,
): Promise<ConversationExecutionHistory | null> {
  const key = executionHistoryStorageKey(conversationId)
  return withLegacyLock(async () => {
    const existing = await storage.getItem<ConversationExecutionHistory>(key)
    if (existing) return existing
    const legacy = await storage.getItem<ExecutionHistoryByConversation>(
      LEGACY_EXECUTION_HISTORY_KEY,
    )
    const old = legacy?.[conversationId]
    if (!old) return null
    const moved = withoutAnswerTexts(old)
    await storage.setItem(key, moved)
    const { [conversationId]: _moved, ...rest } = legacy
    if (Object.keys(rest).length === 0) {
      await storage.removeItem(LEGACY_EXECUTION_HISTORY_KEY)
    } else {
      await storage.setItem(LEGACY_EXECUTION_HISTORY_KEY, rest)
    }
    return moved
  })
}

export async function readConversationExecutionHistory(
  conversationId: string,
): Promise<ConversationExecutionHistory | null> {
  const key = executionHistoryStorageKey(conversationId)
  const existing = await storage.getItem<ConversationExecutionHistory>(key)
  if (existing) return existing
  return moveLegacyConversation(conversationId)
}

export async function upsertConversationExecutionTask(
  task: ExecutionTaskRecord,
): Promise<void> {
  const history =
    (await readConversationExecutionHistory(task.conversationId)) ??
    createConversationHistory(task.conversationId)
  await storage.setItem(
    executionHistoryStorageKey(task.conversationId),
    upsertTaskInHistory(history, withoutAnswerText(task)),
  )
}

export async function removeConversationExecutionHistory(
  conversationId: string,
): Promise<void> {
  await storage.removeItem(executionHistoryStorageKey(conversationId))
  await withLegacyLock(async () => {
    const legacy = await storage.getItem<ExecutionHistoryByConversation>(
      LEGACY_EXECUTION_HISTORY_KEY,
    )
    if (!legacy || !(conversationId in legacy)) return
    const { [conversationId]: _removed, ...rest } = legacy
    if (Object.keys(rest).length === 0) {
      await storage.removeItem(LEGACY_EXECUTION_HISTORY_KEY)
    } else {
      await storage.setItem(LEGACY_EXECUTION_HISTORY_KEY, rest)
    }
  })
}

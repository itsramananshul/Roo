import { beforeEach, describe, expect, it, mock } from 'bun:test'
import type { ConversationExecutionHistory, ExecutionTaskRecord } from './types'

const saved = new Map<string, unknown>()
const reads: string[] = []
const writes: string[] = []

mock.module('@wxt-dev/storage', () => ({
  storage: {
    defineItem: (key: string, options?: { fallback?: unknown }) => ({
      getValue: async () => {
        reads.push(key)
        return saved.has(key) ? saved.get(key) : options?.fallback
      },
      setValue: async (value: unknown) => {
        writes.push(key)
        saved.set(key, value)
      },
      removeValue: async () => {
        writes.push(key)
        saved.delete(key)
      },
    }),
    getItem: async (key: string, options?: { fallback?: unknown }) => {
      reads.push(key)
      return saved.has(key) ? saved.get(key) : (options?.fallback ?? null)
    },
    setItem: async (key: string, value: unknown) => {
      writes.push(key)
      if (value == null) saved.delete(key)
      else saved.set(key, value)
    },
    removeItem: async (key: string) => {
      writes.push(key)
      saved.delete(key)
    },
  },
}))

const {
  readConversationExecutionHistory,
  removeConversationExecutionHistory,
  upsertConversationExecutionTask,
} = await import('./storage')

const LEGACY_KEY = 'local:executionHistoryByConversation'
const chatKey = (id: string) => `local:executionHistory:${id}`

function task(
  overrides: Partial<ExecutionTaskRecord> & { responseText?: string } = {},
): ExecutionTaskRecord {
  return {
    id: 'task-1',
    conversationId: 'conv-a',
    promptText: 'first',
    startedAt: '2026-12-27T10:00:00.000Z',
    status: 'completed',
    actionCount: 1,
    approvalCount: 0,
    deniedCount: 0,
    errorCount: 0,
    steps: [],
    ...overrides,
  }
}

function history(
  conversationId: string,
  tasks: ExecutionTaskRecord[],
): ConversationExecutionHistory {
  return { conversationId, updatedAt: 1, tasks }
}

beforeEach(() => {
  saved.clear()
  reads.length = 0
  writes.length = 0
})

describe('execution history storage', () => {
  it('stores each chat under its own key and moves old data there', async () => {
    const oldA = task({ id: 'old-a', conversationId: 'conv-a' })
    const oldB = task({ id: 'old-b', conversationId: 'conv-b' })
    saved.set(LEGACY_KEY, {
      'conv-a': history('conv-a', [oldA]),
      'conv-b': history('conv-b', [oldB]),
    })

    const added = task({ id: 'new-a', conversationId: 'conv-a' })
    await upsertConversationExecutionTask(added)

    expect(saved.get(LEGACY_KEY)).toEqual({
      'conv-b': history('conv-b', [oldB]),
    })
    expect(saved.get(chatKey('conv-a'))).toMatchObject({
      conversationId: 'conv-a',
      tasks: [oldA, added],
    })
    expect(
      (
        (await readConversationExecutionHistory('conv-a')) as {
          tasks: ExecutionTaskRecord[]
        }
      ).tasks.map((item) => item.id),
    ).toEqual(['old-a', 'new-a'])

    // A save now reads and writes only this chat's key.
    reads.length = 0
    writes.length = 0
    await upsertConversationExecutionTask(
      task({ id: 'new-a', conversationId: 'conv-a', promptText: 'edited' }),
    )
    expect(reads).toEqual([chatKey('conv-a')])
    expect(writes).toEqual([chatKey('conv-a')])
  })

  it('does not keep the full answer text in stored tasks', async () => {
    const answer = task({ id: 'with-answer', responseText: 'a long answer' })
    await upsertConversationExecutionTask(answer)

    const stored = saved.get(chatKey('conv-a')) as ConversationExecutionHistory
    expect(stored.tasks[0]).not.toHaveProperty('responseText')
  })

  it('drops the full answer text when moving old data', async () => {
    const old = task({ id: 'old-a', responseText: 'old long answer' })
    saved.set(LEGACY_KEY, { 'conv-a': history('conv-a', [old]) })

    const moved = await readConversationExecutionHistory('conv-a')

    expect(moved?.tasks[0]).not.toHaveProperty('responseText')
    expect(saved.has(LEGACY_KEY)).toBe(false)
  })

  it('removes only the deleted chat from both stores', async () => {
    const oldB = task({ id: 'old-b', conversationId: 'conv-b' })
    saved.set(LEGACY_KEY, { 'conv-b': history('conv-b', [oldB]) })
    saved.set(chatKey('conv-a'), history('conv-a', [task()]))

    await removeConversationExecutionHistory('conv-a')
    expect(saved.has(chatKey('conv-a'))).toBe(false)
    expect(saved.get(LEGACY_KEY)).toEqual({
      'conv-b': history('conv-b', [oldB]),
    })
  })
})

import { describe, expect, it, mock } from 'bun:test'
import {
  resolveRestoredChatTarget,
  restoreServerConversation,
} from './chat-session-restore'
import type { SidepanelChatTarget } from './sidepanel-chat-targets'

describe('restoreServerConversation', () => {
  it('waits for target selection before enabling a restored conversation', async () => {
    const steps: string[] = []
    await restoreServerConversation({
      conversationId: 'c1',
      fetchConversation: async () => ({ id: 'c1', messages: [] }),
      isCancelled: () => false,
      onRestore: async () => {
        steps.push('select agent')
        await Promise.resolve()
        steps.push('install transcript')
      },
      onError: () => {},
      onSettled: () => {
        steps.push('enable composer')
      },
    })
    expect(steps).toEqual([
      'select agent',
      'install transcript',
      'enable composer',
    ])
  })

  it('reports a missing row so the composer cannot send into an unrelated chat', async () => {
    const onMissing = mock(() => {})
    await restoreServerConversation({
      conversationId: 'deleted',
      fetchConversation: async () => null,
      isCancelled: () => false,
      onRestore: () => {
        throw new Error('must not restore')
      },
      onMissing,
      onError: () => {},
      onSettled: () => {},
    })
    expect(onMissing).toHaveBeenCalledTimes(1)
  })

  it('tells onMissing when the restore is no longer wanted after it waits', async () => {
    let cancelled = false
    let stillWanted: (() => boolean) | undefined
    await restoreServerConversation({
      conversationId: 'deleted',
      fetchConversation: async () => null,
      isCancelled: () => cancelled,
      onRestore: () => {},
      onMissing: async (check) => {
        stillWanted = check
        await Promise.resolve()
        cancelled = true
      },
      onError: () => {},
      onSettled: () => {},
    })
    expect(stillWanted?.()).toBe(false)
  })

  it('does not settle a view cancelled while selecting its target', async () => {
    let cancelled = false
    const onSettled = mock(() => {})
    await restoreServerConversation({
      conversationId: 'c1',
      fetchConversation: async () => ({ id: 'c1', messages: [] }),
      isCancelled: () => cancelled,
      onRestore: async () => {
        await Promise.resolve()
        cancelled = true
      },
      onError: () => {},
      onSettled,
    })
    expect(onSettled).not.toHaveBeenCalled()
  })
  it('applies the restored conversation and settles', async () => {
    const onRestore = mock(() => {})
    const onError = mock(() => {})
    const onSettled = mock(() => {})

    await restoreServerConversation({
      conversationId: 'c1',
      fetchConversation: async () => ({ id: 'c1', messages: [] }),
      isCancelled: () => false,
      onRestore,
      onError,
      onSettled,
    })

    expect(onRestore).toHaveBeenCalledWith({ id: 'c1', messages: [] })
    expect(onError).not.toHaveBeenCalled()
    expect(onSettled).toHaveBeenCalledTimes(1)
  })

  it('settles without restoring when the conversation is missing', async () => {
    const onRestore = mock(() => {})
    const onSettled = mock(() => {})

    await restoreServerConversation({
      conversationId: 'c1',
      fetchConversation: async () => null,
      isCancelled: () => false,
      onRestore,
      onError: mock(() => {}),
      onSettled,
    })

    expect(onRestore).not.toHaveBeenCalled()
    expect(onSettled).toHaveBeenCalledTimes(1)
  })

  it('ignores a stale response when cancelled mid-flight', async () => {
    const onRestore = mock(() => {})
    const onError = mock(() => {})
    const onSettled = mock(() => {})

    await restoreServerConversation({
      conversationId: 'c1',
      fetchConversation: async () => ({ id: 'c1', messages: [] }),
      isCancelled: () => true,
      onRestore,
      onError,
      onSettled,
    })

    expect(onRestore).not.toHaveBeenCalled()
    expect(onError).not.toHaveBeenCalled()
    expect(onSettled).not.toHaveBeenCalled()
  })

  it('reports the error but still settles on failure', async () => {
    const onError = mock(() => {})
    const onSettled = mock(() => {})
    const failure = new Error('network down')

    await restoreServerConversation({
      conversationId: 'c1',
      fetchConversation: async () => {
        throw failure
      },
      isCancelled: () => false,
      onRestore: mock(() => {}),
      onError,
      onSettled,
    })

    expect(onError).toHaveBeenCalledWith(failure)
    expect(onSettled).toHaveBeenCalledTimes(1)
  })

  it('neither reports nor settles when cancelled during a failure', async () => {
    const onError = mock(() => {})
    const onSettled = mock(() => {})

    await restoreServerConversation({
      conversationId: 'c1',
      fetchConversation: async () => {
        throw new Error('boom')
      },
      isCancelled: () => true,
      onRestore: mock(() => {}),
      onError,
      onSettled,
    })

    expect(onError).not.toHaveBeenCalled()
    expect(onSettled).not.toHaveBeenCalled()
  })
})

describe('conversation target ownership', () => {
  const llm = { kind: 'llm', id: 'openai' } as SidepanelChatTarget
  const codex = {
    kind: 'acp',
    id: 'codex',
    agentId: 'codex',
    agentType: 'codex',
  } as SidepanelChatTarget
  const otherCodex = {
    kind: 'acp',
    id: 'other',
    agentId: 'other',
    agentType: 'codex',
  } as SidepanelChatTarget
  const targets = [llm, codex, otherCodex]
  it('resumes the exact ACP agent even if another agent is selected', () => {
    expect(
      resolveRestoredChatTarget(
        { id: 'c1', messages: [], targetType: 'codex', agentId: 'codex' },
        targets,
        otherCodex,
      ),
    ).toBe(codex)
  })
  it('continues a removed agent chat on an agent of the same kind', () => {
    expect(
      resolveRestoredChatTarget(
        { id: 'c1', messages: [], targetType: 'codex', agentId: 'removed' },
        targets,
        llm,
      ),
    ).toBe(codex)
  })
  it('prefers the agent for new chats among those of the same kind', () => {
    expect(
      resolveRestoredChatTarget(
        { id: 'c1', messages: [], targetType: 'codex', agentId: 'removed' },
        targets,
        otherCodex,
      ),
    ).toBe(otherCodex)
  })
  it('never takes one custom program for another', () => {
    const openCode = {
      kind: 'acp',
      id: 'opencode',
      agentId: 'opencode',
      agentType: 'custom',
    } as SidepanelChatTarget
    expect(
      resolveRestoredChatTarget(
        { id: 'c1', messages: [], targetType: 'custom', agentId: 'gemini' },
        [...targets, openCode],
        openCode,
      ),
    ).toBeUndefined()
  })
  it('never substitutes an agent of another kind for a removed one', () => {
    expect(
      resolveRestoredChatTarget(
        { id: 'c1', messages: [], targetType: 'claude', agentId: 'removed' },
        targets,
        codex,
      ),
    ).toBeUndefined()
  })
  it('restores native history using an LLM instead of the currently selected ACP agent', () => {
    expect(
      resolveRestoredChatTarget(
        { id: 'c1', messages: [], targetType: 'browseros' },
        targets,
        codex,
      ),
    ).toBe(llm)
    expect(
      resolveRestoredChatTarget(
        { id: 'c1', messages: [], targetType: 'browseros' },
        targets,
        llm,
      ),
    ).toBe(llm)
  })
})

describe('restoring while Roo starts', () => {
  const run = (failures: unknown[], isCancelled = () => false) => {
    const seen = { fetches: 0, restored: '', error: '' }
    const done = restoreServerConversation({
      conversationId: 'a',
      fetchConversation: async (id) => {
        const failure = failures[seen.fetches]
        seen.fetches += 1
        if (failure) throw failure
        return { id, messages: [] }
      },
      isCancelled,
      onRestore: ({ id }) => {
        seen.restored = id
      },
      onError: (error) => {
        seen.error = String(error)
      },
      onSettled: () => {},
      startupWait: { totalMs: 60, everyMs: 5 },
    })
    return done.then(() => seen)
  }
  const notUpYet = new TypeError('Failed to fetch')

  it('waits for the server instead of failing at once', async () => {
    expect(await run([notUpYet, notUpYet])).toEqual({
      fetches: 3,
      restored: 'a',
      error: '',
    })
  })

  it('gives up when the server never answers', async () => {
    const seen = await run(Array(100).fill(notUpYet))

    expect(seen.error).toContain('Failed to fetch')
    expect(seen.fetches).toBeLessThan(100)
  })

  it('does not repeat a request the server answered with an error', async () => {
    const seen = await run([new Error('Failed to load conversation (500)')])

    expect(seen).toMatchObject({ fetches: 1, restored: '' })
  })

  it('stops waiting once another chat is opened', async () => {
    let checks = 0
    const seen = await run(Array(100).fill(notUpYet), () => ++checks > 1)

    expect(seen.fetches).toBeLessThan(4)
    expect(seen.error).toBe('')
  })
})

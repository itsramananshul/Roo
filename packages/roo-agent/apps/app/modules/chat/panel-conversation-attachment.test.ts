import { describe, expect, it, mock } from 'bun:test'
import type { ConversationPanelAssignment } from '@roo/shared/schemas/conversation-panels'
import type { ConversationRunState } from './conversation-run-client'
import {
  PanelConversationAttachment,
  type PanelConversationAttachmentDeps,
} from './panel-conversation-attachment'

const view = (runId = 'r1'): ConversationPanelAssignment => ({
  tabId: 7,
  conversationId: 'chat',
  runId,
  status: 'running',
})
const state = (runId = 'r1'): ConversationRunState => ({
  conversationId: 'chat',
  runId,
  status: 'running',
  messages: [],
})
const tick = () => new Promise((resolve) => setTimeout(resolve, 5))
function fixture(
  load: PanelConversationAttachmentDeps['load'] = async () => state(),
) {
  const attach = mock(
    async (_state: ConversationRunState, _isCurrent: () => boolean) => {},
  )
  const clear = mock((_id: string) => {})
  const ownsLocalStream = mock((_id: string, _runId: string) => false)
  const reportError = mock((_error: unknown) => {})
  const controller = new PanelConversationAttachment({
    load,
    attach,
    clear,
    ownsLocalStream,
    reportError,
    retryMs: 1,
  })
  return { controller, attach, clear, ownsLocalStream, reportError }
}

describe('panel attachment lifecycle', () => {
  it('discards pending hydration when New conversation retires the old one', async () => {
    let resolve!: (state: ConversationRunState) => void
    const f = fixture(
      () =>
        new Promise((r) => {
          resolve = r
        }),
    )
    f.controller.update(view())
    f.controller.retire('chat')
    resolve(state())
    await tick()
    f.controller.update(view()) // delayed heartbeat from before deletion
    expect(f.attach).not.toHaveBeenCalled()
    f.controller.dispose()
  })

  it('invalidates a pending attachment when its tab binding disappears', async () => {
    let resolve!: (state: ConversationRunState) => void
    const f = fixture(
      () =>
        new Promise((r) => {
          resolve = r
        }),
    )
    f.controller.update(view())
    f.controller.update(undefined)
    resolve(state())
    await tick()
    expect(f.clear).toHaveBeenCalledWith('chat')
    expect(f.attach).not.toHaveBeenCalled()
    f.controller.dispose()
  })

  it('keeps a conversation that still exists when its binding disappears', async () => {
    // A server restart forgets routing: the binding goes, the conversation
    // (and possibly its resumed run) does not.
    const stillExists = mock(async () => true)
    const attach = mock(async () => {})
    const clear = mock((_id: string) => {})
    const controller = new PanelConversationAttachment({
      load: async () => state(),
      attach,
      clear,
      stillExists,
      ownsLocalStream: () => false,
      reportError: () => {},
    })
    controller.update(view())
    await tick()
    controller.update(undefined)
    await tick()
    expect(stillExists).toHaveBeenCalledWith('chat', expect.any(AbortSignal))
    expect(clear).not.toHaveBeenCalled()

    // When in doubt (server unreachable) the transcript stays too.
    stillExists.mockImplementationOnce(async () => {
      throw new Error('offline')
    })
    controller.update(view('r2'))
    await tick()
    controller.update(undefined)
    await tick()
    expect(clear).not.toHaveBeenCalled()

    // A deleted conversation is cleared.
    stillExists.mockImplementationOnce(async () => false)
    controller.update(view('r3'))
    await tick()
    controller.update(undefined)
    await tick()
    expect(clear).toHaveBeenCalledWith('chat')
    controller.dispose()
  })

  it('keeps a completed conversation attached and does not hydrate on heartbeats', async () => {
    const f = fixture()
    f.controller.update(view())
    await tick()
    f.controller.update(view())
    f.controller.update({ ...view(), status: 'completed' })
    expect(f.attach).toHaveBeenCalledTimes(1)
    expect(f.clear).not.toHaveBeenCalled()
    f.controller.dispose()
  })

  it('retries fetch failures and SDK errors without waiting for a storage change', async () => {
    let attempts = 0
    const f = fixture(async () => {
      if (++attempts === 1) throw new Error('offline')
      return state()
    })
    f.controller.update(view())
    await tick()
    expect(f.attach).toHaveBeenCalledTimes(1)
    f.controller.retry() // SDK reports onError without rejecting resumeStream
    await tick()
    expect(f.attach).toHaveBeenCalledTimes(2)
    f.controller.dispose()
  })

  it('rejects old hydration after a newer run assignment arrives', async () => {
    let resolveOld!: (state: ConversationRunState) => void
    let calls = 0
    const f = fixture(async () => {
      if (++calls === 1)
        return new Promise((r) => {
          resolveOld = r
        })
      return state('r2')
    })
    f.controller.update(view())
    f.controller.update(view('r2'))
    await tick()
    resolveOld(state())
    await tick()
    expect(f.attach).toHaveBeenCalledTimes(1)
    expect(f.attach.mock.calls[0]?.[0].runId).toBe('r2')
    f.controller.dispose()
  })

  it('adopts a locally submitted run without interrupting its POST stream', async () => {
    const f = fixture()
    f.ownsLocalStream.mockImplementation(() => true)
    f.controller.update(view())
    await tick()
    expect(f.attach).not.toHaveBeenCalled()
    f.controller.dispose()
  })

  it('never switches a panel showing another conversation to a routed run', async () => {
    // The panel shows the chat the user picked; a run of another conversation
    // (a phone message, a follow-up, a resumed run) is routed to its tab.
    let shown = 'picked'
    let runId = 'r1'
    const attach = mock(async () => {})
    const controller = new PanelConversationAttachment({
      load: async () => state(runId),
      attach,
      clear: () => {},
      ownsLocalStream: () => false,
      mayShow: (id) => id === shown,
      reportError: () => {},
      retryMs: 1,
    })
    controller.update(view())
    await tick()
    runId = 'r2'
    controller.update(view('r2'))
    await tick()
    controller.retry()
    await tick()
    expect(attach).not.toHaveBeenCalled()

    // Its own conversation's next run is still followed.
    shown = 'chat'
    runId = 'r3'
    controller.update(view('r3'))
    await tick()
    expect(attach).toHaveBeenCalledTimes(1)
    controller.dispose()
  })

  it('drops a hydration when the user picks another conversation meanwhile', async () => {
    let resolve!: (state: ConversationRunState) => void
    let shown = 'chat'
    const attach = mock(async () => {})
    const controller = new PanelConversationAttachment({
      load: () =>
        new Promise((r) => {
          resolve = r
        }),
      attach,
      clear: () => {},
      ownsLocalStream: () => false,
      mayShow: (id) => id === shown,
      reportError: () => {},
    })
    controller.update(view())
    shown = 'picked'
    resolve(state())
    await tick()
    expect(attach).not.toHaveBeenCalled()
    controller.dispose()
  })

  it('checks the shown conversation again after detaching the old stream', async () => {
    let shown = 'chat'
    let current = false
    const controller = new PanelConversationAttachment({
      load: async () => state(),
      attach: async (_state, isCurrent) => {
        shown = 'picked' // a history pick lands while the old stream unwinds
        current = isCurrent()
      },
      clear: () => {},
      ownsLocalStream: () => false,
      mayShow: (id) => id === shown,
      reportError: () => {},
    })
    controller.update(view())
    await tick()
    expect(current).toBe(false)
    controller.dispose()
  })
})

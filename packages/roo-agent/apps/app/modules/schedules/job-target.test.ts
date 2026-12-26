import { describe, expect, it } from 'bun:test'
import type { SidepanelChatTarget } from '@/modules/chat/sidepanel-chat-targets'
import { jobNeedsTarget, refineProviderId, shownJobTarget } from './job-target'

const target = (id: string, kind: 'llm' | 'acp') =>
  ({ id, kind, name: id }) as SidepanelChatTarget
const targets = [target('gpt', 'llm'), target('codex', 'acp')]

describe('shownJobTarget', () => {
  it('shows what a task without its own choice runs on, an agent included', () => {
    expect(
      shownJobTarget({ targets, chosenId: undefined, defaultId: 'codex' })?.id,
    ).toBe('codex')
    expect(
      shownJobTarget({ targets, chosenId: undefined, defaultId: null })?.id,
    ).toBe('gpt')
  })

  it('shows the task’s own choice over the default', () => {
    expect(
      shownJobTarget({ targets, chosenId: 'gpt', defaultId: 'codex' })?.id,
    ).toBe('gpt')
  })
})

describe('jobNeedsTarget', () => {
  const base = {
    targets,
    chosenId: undefined,
    deletedName: undefined,
    loaded: true,
  }

  it('is satisfied by a choice, or by following the default', () => {
    expect(jobNeedsTarget({ ...base, chosenId: 'gpt' })).toBe(false)
    expect(jobNeedsTarget(base)).toBe(false)
  })

  // Showing the default in its place let one press of Update move the task to
  // a model nobody chose for it.
  it('asks for one when the task’s own was deleted', () => {
    expect(jobNeedsTarget({ ...base, deletedName: 'My Claude' })).toBe(true)
    expect(jobNeedsTarget({ ...base, chosenId: 'deleted' })).toBe(true)
  })

  it('is satisfied once another one is chosen', () => {
    expect(
      jobNeedsTarget({ ...base, deletedName: 'My Claude', chosenId: 'codex' }),
    ).toBe(false)
  })

  it('does not call a choice deleted when the lists could not be read', () => {
    expect(
      jobNeedsTarget({ ...base, chosenId: 'deleted', loaded: false }),
    ).toBe(false)
  })
})

describe('refineProviderId', () => {
  // The server refuses to rewrite with a coding agent named, and picks a model
  // by itself when nothing is.
  it('names a model, and leaves the choice to the server for an agent', () => {
    const base = { targets, defaultId: 'codex' }
    expect(refineProviderId({ ...base, chosenId: 'gpt' })).toBe('gpt')
    expect(refineProviderId({ ...base, chosenId: 'codex' })).toBe(undefined)
    expect(refineProviderId({ ...base, chosenId: undefined })).toBe(undefined)
    expect(refineProviderId({ ...base, chosenId: 'deleted' })).toBe(undefined)
  })
})

import { describe, expect, it } from 'bun:test'
import type { SidepanelChatTarget } from '@/modules/chat/sidepanel-chat-targets'
import {
  jobProviderIdToSave,
  refineProviderId,
  shownJobTarget,
} from './job-target'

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

describe('jobProviderIdToSave', () => {
  const base = { targets, defaultId: 'codex', loaded: true }

  it('saves a choice, and leaves a task that follows the default alone', () => {
    expect(jobProviderIdToSave({ ...base, chosenId: 'gpt' })).toBe('gpt')
    expect(jobProviderIdToSave({ ...base, chosenId: undefined })).toBe(
      undefined,
    )
  })

  // The server keeps the stored id when none is sent, so a task on a deleted
  // provider went on failing after an edit that showed a working one.
  it('saves the provider shown in place of a deleted one', () => {
    expect(jobProviderIdToSave({ ...base, chosenId: 'deleted' })).toBe('codex')
  })

  it('keeps the choice when the lists could not be read', () => {
    expect(
      jobProviderIdToSave({
        targets: [target('gpt', 'llm')],
        defaultId: 'gpt',
        loaded: false,
        chosenId: 'codex',
      }),
    ).toBe('codex')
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

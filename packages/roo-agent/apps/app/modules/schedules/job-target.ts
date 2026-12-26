import {
  resolveSidepanelChatTarget,
  type SidepanelChatTarget,
} from '@/modules/chat/sidepanel-chat-targets'

interface JobTargetInput {
  targets: SidepanelChatTarget[]
  /** The task's own choice; absent when it follows the default. */
  chosenId: string | undefined
  defaultId: string | null
}

/** The provider or agent a scheduled task runs on, as its dialog shows it. */
export function shownJobTarget({
  targets,
  chosenId,
  defaultId,
}: JobTargetInput): SidepanelChatTarget | undefined {
  return (
    targets.find((target) => target.id === chosenId) ??
    resolveSidepanelChatTarget({ targets, defaultTargetId: defaultId })
  )
}

/**
 * The provider id to store for a task, or undefined to follow the default.
 *
 * A choice that was deleted is replaced by the one the dialog shows instead of
 * it. Until the lists have loaded, "not in the list" does not mean deleted, so
 * the choice is kept.
 */
export function jobProviderIdToSave({
  loaded,
  ...input
}: JobTargetInput & { loaded: boolean }): string | undefined {
  if (!input.chosenId || !loaded) return input.chosenId
  return shownJobTarget(input)?.id
}

/**
 * The provider that rewrites a task's prompt, or undefined to let the server
 * choose. Rewriting needs a model, and the server refuses a named coding agent.
 */
export function refineProviderId(input: JobTargetInput): string | undefined {
  const target = shownJobTarget(input)
  return target?.kind === 'llm' ? target.id : undefined
}

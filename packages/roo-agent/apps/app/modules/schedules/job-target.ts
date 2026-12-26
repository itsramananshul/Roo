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
 * Whether the user has to choose what a task runs on, because what it ran on
 * was deleted. Nothing is chosen for them: the task would otherwise move to the
 * default without anyone having asked for that. Until the lists have loaded,
 * "not in the list" does not mean deleted.
 */
export function jobNeedsTarget({
  targets,
  chosenId,
  deletedName,
  loaded,
}: Omit<JobTargetInput, 'defaultId'> & {
  deletedName: string | undefined
  loaded: boolean
}): boolean {
  if (!chosenId) return Boolean(deletedName)
  return loaded && !targets.some((target) => target.id === chosenId)
}

/**
 * The provider that rewrites a task's prompt, or undefined to let the server
 * choose. Rewriting needs a model, and the server refuses a named coding agent.
 */
export function refineProviderId(input: JobTargetInput): string | undefined {
  const target = shownJobTarget(input)
  return target?.kind === 'llm' ? target.id : undefined
}

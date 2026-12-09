import { storage } from '@wxt-dev/storage'
import {
  getDefaultStarterPrompts,
  resolveStarterPrompts,
  type StarterPrompt,
  starterPromptsSchema,
} from './starter-prompts'

// There is one chat mode, so there is one set of shortcuts. It keeps the
// storage key of the former Agent mode, the default mode, so shortcuts users
// saved there survive. The former Chat set (`local:chatStarterPrompts`) is no
// longer read. The three slots commit together.
const store = storage.defineItem<StarterPrompt[]>('local:agentStarterPrompts', {
  fallback: getDefaultStarterPrompts(),
})

/**
 * Observes preferences across extension surfaces, including the initial load.
 * The returned cleanup owns both the storage subscription and pending read.
 */
export function observeStarterPrompts(
  onChange: (prompts: StarterPrompt[]) => void,
  onError: (error: unknown) => void,
): () => void {
  let active = true
  let changed = false
  // Subscribe before reading. A slow initial read must not replace a newer
  // storage event emitted by a save in this or another tab.
  const unwatch = store.watch((value) => {
    changed = true
    if (active) onChange(resolveStarterPrompts(value))
  })
  store.getValue().then(
    (value) => {
      if (active && !changed) onChange(resolveStarterPrompts(value))
    },
    (error) => {
      if (active && !changed) onError(error)
    },
  )
  return () => {
    active = false
    unwatch()
  }
}

export async function saveStarterPrompts(
  prompts: StarterPrompt[],
): Promise<void> {
  await store.setValue(starterPromptsSchema.parse(prompts))
}

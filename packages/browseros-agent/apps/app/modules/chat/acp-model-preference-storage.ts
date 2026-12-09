import { storage } from '@wxt-dev/storage'
import {
  type AcpModelPreferences,
  sanitizeAcpModelPreferences,
  withAcpModelPreference,
} from './acp-model-preference'

// Extension-wide, so the side panel, new tab and every window share one set.
const store = storage.defineItem<AcpModelPreferences>(
  'local:acpModelPreferences',
  { fallback: {} },
)

/**
 * Observes the sticky model choices across extension surfaces, including the
 * initial load. Subscribes before reading so a slow first read cannot replace
 * a newer change from another tab.
 */
export function observeAcpModelPreferences(
  onChange: (preferences: AcpModelPreferences) => void,
  onError: (error: unknown) => void,
): () => void {
  let active = true
  let changed = false
  const unwatch = store.watch((value) => {
    changed = true
    if (active) onChange(sanitizeAcpModelPreferences(value))
  })
  store.getValue().then(
    (value) => {
      if (active && !changed) onChange(sanitizeAcpModelPreferences(value))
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

/** Sets this agent's sticky model, or clears it for "Agent default". */
export async function saveAcpModelPreference(
  agentId: string,
  modelId: string | undefined,
): Promise<void> {
  const current = sanitizeAcpModelPreferences(await store.getValue())
  await store.setValue(withAcpModelPreference(current, agentId, modelId))
}

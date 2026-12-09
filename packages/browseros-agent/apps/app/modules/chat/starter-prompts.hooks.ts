import { useEffect, useState } from 'react'
import { logError } from '@/lib/log-error'
import { getDefaultStarterPrompts } from './starter-prompts'
import { observeStarterPrompts } from './starter-prompts-storage'

/** Loads and observes the saved shortcuts. */
export function useStarterPrompts() {
  const [prompts, setPrompts] = useState(() => getDefaultStarterPrompts())
  const [isLoading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState(false)
  const [attempt, setAttempt] = useState(0)

  // biome-ignore lint/correctness/useExhaustiveDependencies: retry must restart the storage subscription and initial read.
  useEffect(() => {
    setLoading(true)
    setLoadError(false)
    return observeStarterPrompts(
      (value) => {
        setPrompts(value)
        setLoading(false)
        setLoadError(false)
      },
      (error) => {
        logError(error, { message: 'Failed to load starter prompts' })
        setLoading(false)
        setLoadError(true)
      },
    )
  }, [attempt])

  return {
    prompts,
    isLoading,
    loadError,
    retry: () => setAttempt((value) => value + 1),
  }
}

import { storage } from '@wxt-dev/storage'
import { useCallback, useEffect, useRef, useState } from 'react'

export const personalizationStorage = storage.defineItem<string>(
  'local:personalization',
  {
    fallback: '',
  },
)

export function usePersonalization() {
  const [personalization, setPersonalizationState] = useState('')
  const isLocalUpdate = useRef(false)
  const debounceTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const pendingValue = useRef<string | null>(null)

  const flush = useCallback(() => {
    if (debounceTimer.current) {
      clearTimeout(debounceTimer.current)
      debounceTimer.current = null
    }
    if (pendingValue.current !== null) {
      const value = pendingValue.current
      pendingValue.current = null
      void personalizationStorage.setValue(value)
    }
  }, [])

  useEffect(() => {
    personalizationStorage.getValue().then(setPersonalizationState)
    const unwatch = personalizationStorage.watch((newValue) => {
      if (!isLocalUpdate.current) {
        setPersonalizationState(newValue ?? '')
      }
      isLocalUpdate.current = false
    })
    return unwatch
  }, [])

  const setPersonalization = useCallback((value: string) => {
    setPersonalizationState(value)
    isLocalUpdate.current = true
    pendingValue.current = value

    if (debounceTimer.current) {
      clearTimeout(debounceTimer.current)
    }
    debounceTimer.current = setTimeout(() => {
      debounceTimer.current = null
      pendingValue.current = null
      personalizationStorage.setValue(value)
    }, 300)
  }, [])

  const clearPersonalization = useCallback(async () => {
    if (debounceTimer.current) {
      clearTimeout(debounceTimer.current)
      debounceTimer.current = null
    }
    pendingValue.current = null
    setPersonalizationState('')
    isLocalUpdate.current = true
    await personalizationStorage.setValue('')
  }, [])

  useEffect(() => {
    const onPageHide = () => flush()
    window.addEventListener('pagehide', onPageHide)
    return () => {
      window.removeEventListener('pagehide', onPageHide)
      flush()
    }
  }, [flush])

  return { personalization, setPersonalization, clearPersonalization }
}

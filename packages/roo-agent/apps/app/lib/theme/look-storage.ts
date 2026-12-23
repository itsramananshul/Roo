import { storage } from '@wxt-dev/storage'
import { useEffect, useState } from 'react'
import { getRooAdapter } from '@/lib/browser/adapter'
import { BROWSER_PREFS } from '@/lib/browser/prefs'

/**
 * Roo's look: the light behind the home page and the Roo Assistant panel,
 * chosen separately for dark and light mode (Settings > Customize Roo).
 */
export type DarkLook = 'glow' | 'neutral' | 'black'
export type LightLook = 'glow' | 'neutral' | 'white'

export const DARK_LOOK_DEFAULT: DarkLook = 'glow'
export const LIGHT_LOOK_DEFAULT: LightLook = 'glow'

export const darkLookStorage = storage.defineItem<DarkLook>('local:darkLook', {
  fallback: DARK_LOOK_DEFAULT,
})

export const lightLookStorage = storage.defineItem<LightLook>(
  'local:lightLook',
  { fallback: LIGHT_LOOK_DEFAULT },
)

const DARK_CLASSES = ['glow', 'neutral', 'black'].map((l) => `roo-dark-${l}`)
const LIGHT_CLASSES = ['glow', 'neutral', 'white'].map((l) => `roo-light-${l}`)

/** Puts the chosen looks on <html> as roo-dark-* and roo-light-* classes. */
export function applyLookClasses(
  root: HTMLElement,
  dark: DarkLook,
  light: LightLook,
): void {
  root.classList.remove(...DARK_CLASSES, ...LIGHT_CLASSES)
  root.classList.add(`roo-dark-${dark}`, `roo-light-${light}`)
}

export function useStoredValue<T>(
  item: {
    getValue: () => Promise<T>
    setValue: (value: T) => Promise<void>
    watch: (cb: (value: T | null) => void) => () => void
  },
  fallback: T,
): [T, (value: T) => void] {
  const [value, setValue] = useState<T>(fallback)

  useEffect(() => {
    let active = true
    let changed = false
    const unwatch = item.watch((next) => {
      changed = true
      if (active) setValue(next ?? fallback)
    })
    void item.getValue().then((next) => {
      if (active && !changed) setValue(next)
    })
    return () => {
      active = false
      unwatch()
    }
  }, [item, fallback])

  const save = (next: T) => {
    setValue(next)
    void item.setValue(next)
  }
  return [value, save]
}

export const useDarkLook = () =>
  useStoredValue<DarkLook>(darkLookStorage, DARK_LOOK_DEFAULT)

export const useLightLook = () =>
  useStoredValue<LightLook>(lightLookStorage, LIGHT_LOOK_DEFAULT)

/** Keeps <html>'s look classes in step with the saved choices. */
export function useApplyLook(): void {
  const [dark] = useDarkLook()
  const [light] = useLightLook()
  useEffect(() => {
    applyLookClasses(document.documentElement, dark, light)
  }, [dark, light])
  useEffect(() => {
    // Older builds saved the removed New look in the native pref. Rewrite it
    // to Classic so a prebuilt browser cannot stay on the old design. Roo's
    // own build no longer registers the pref, where the read is unavailable.
    const adapter = getRooAdapter()
    void adapter
      .getPref(BROWSER_PREFS.APPEARANCE_LOOK)
      .then((pref) => {
        if (pref?.value === 'new') {
          return adapter.setPref(BROWSER_PREFS.APPEARANCE_LOOK, 'classic')
        }
      })
      .catch(() => undefined)
  }, [])
}

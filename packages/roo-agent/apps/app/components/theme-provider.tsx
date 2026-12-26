import { createContext, useContext, useSyncExternalStore } from 'react'
import {
  APPEARANCE_DEFAULT,
  type DarkLook,
  type LightLook,
  type Mode,
  type Theme,
} from '@/lib/theme/appearance'
import {
  type AppearanceStore,
  createAppearanceStore,
} from '@/lib/theme/appearance-store'

type ThemeProviderState = {
  /**
   * The one selected choice. For someone who never chose, the mode on screen.
   * Undefined until the saved choice is known.
   */
  theme: Theme | undefined
  /** The mode on screen now: what "system" means at this moment. */
  mode: Mode | undefined
  darkLook: DarkLook
  lightLook: LightLook
  setTheme: (theme: Theme) => void
  /** Picks a look and switches to the mode it belongs to. */
  setDarkLook: (look: DarkLook) => void
  setLightLook: (look: LightLook) => void
}

const initialState: ThemeProviderState = {
  theme: undefined,
  mode: undefined,
  darkLook: APPEARANCE_DEFAULT.darkLook,
  lightLook: APPEARANCE_DEFAULT.lightLook,
  setTheme: () => null,
  setDarkLook: () => null,
  setLightLook: () => null,
}

const ThemeProviderContext = createContext<ThemeProviderState>(initialState)

export function AppearanceProvider({
  store,
  children,
}: {
  store: AppearanceStore
  children: React.ReactNode
}) {
  const { appearance, mode } = useSyncExternalStore(
    store.subscribe,
    store.getState,
  )
  const { darkLook, lightLook } = appearance ?? initialState

  const value: ThemeProviderState = {
    theme: appearance?.theme ?? mode ?? undefined,
    mode: mode ?? undefined,
    darkLook,
    lightLook,
    setTheme: (next) => void store.choose({ theme: next }),
    setDarkLook: (look) => void store.choose({ theme: 'dark', darkLook: look }),
    setLightLook: (look) =>
      void store.choose({ theme: 'light', lightLook: look }),
  }

  return (
    <ThemeProviderContext.Provider value={value}>
      {children}
    </ThemeProviderContext.Provider>
  )
}

let pageStore: AppearanceStore | undefined

/**
 * @public
 */
export function ThemeProvider({ children }: { children: React.ReactNode }) {
  pageStore ??= createAppearanceStore()
  return <AppearanceProvider store={pageStore}>{children}</AppearanceProvider>
}

export const useTheme = () => {
  const context = useContext(ThemeProviderContext)

  if (context === undefined)
    throw new Error('useTheme must be used within a ThemeProvider')

  return context
}

import { storage } from '@wxt-dev/storage'
import { logError } from '@/lib/log-error'
import {
  type Appearance,
  applyAppearance,
  type Mode,
  parseAppearance,
  recallAppearance,
  rememberAppearance,
  resolveMode,
  SYSTEM_DARK_QUERY,
} from './appearance'
import { darkLookStorage, lightLookStorage } from './look-storage'
import { themeStorage } from './theme-storage'

const ITEMS = {
  theme: themeStorage,
  darkLook: darkLookStorage,
  lightLook: lightLookStorage,
}

export interface AppearanceState {
  /** Null until the saved choice is known. */
  appearance: Appearance | null
  /** The mode on screen now. */
  mode: Mode | null
}

export interface AppearanceStore {
  getState: () => AppearanceState
  subscribe: (listener: () => void) => () => void
  /** Shows the choice at once here and saves it for every other Roo page. */
  choose: (choice: Partial<Appearance>) => Promise<void>
}

async function readSaved(): Promise<Appearance> {
  const [theme, darkLook, lightLook] = await storage.getItems([
    ITEMS.theme,
    ITEMS.darkLook,
    ITEMS.lightLook,
  ])
  return parseAppearance({
    theme: theme?.value,
    darkLook: darkLook?.value,
    lightLook: lightLook?.value,
  })
}

/** One write, so no other page ever sees the new mode with the old look. */
async function writeSaved(choice: Partial<Appearance>): Promise<void> {
  const keys = Object.keys(choice) as (keyof Appearance)[]
  await storage.setItems(
    keys.map((key) => ({ key: ITEMS[key].key, value: choice[key] })),
  )
}

/**
 * The one copy of the appearance on this page. Everything that shows or
 * changes it uses this, so the page, the mode switches and the selected look
 * card cannot disagree.
 */
export function createAppearanceStore(): AppearanceStore {
  const system = window.matchMedia(SYSTEM_DARK_QUERY)
  const listeners = new Set<() => void>()
  let state: AppearanceState = { appearance: null, mode: null }
  let saving = 0
  let latest = 0

  const show = (appearance: Appearance) => {
    const mode = resolveMode(appearance.theme, system.matches)
    const shown = state.appearance
    if (
      shown?.theme === appearance.theme &&
      shown.darkLook === appearance.darkLook &&
      shown.lightLook === appearance.lightLook &&
      state.mode === mode
    ) {
      return
    }
    state = { appearance, mode }
    applyAppearance(document.documentElement, appearance, system.matches)
    rememberAppearance(appearance)
    for (const listener of listeners) listener()
  }

  /**
   * Storage events say that something changed, not what is saved now: by the
   * time one arrives a newer choice may have been made. So read again, and
   * drop the answer if anything newer started meanwhile.
   */
  const reload = async () => {
    if (saving > 0) return
    latest += 1
    const turn = latest
    let saved: Appearance
    try {
      saved = await readSaved()
    } catch (error) {
      logError(error, { message: 'Failed to read the appearance' })
      saved = state.appearance ?? parseAppearance(null)
    }
    if (turn === latest) show(saved)
  }

  const choose = async (choice: Partial<Appearance>) => {
    latest += 1
    saving += 1
    show({ ...(state.appearance ?? parseAppearance(null)), ...choice })
    try {
      await writeSaved(choice)
    } catch (error) {
      logError(error, { message: 'Failed to save the appearance' })
    }
    saving -= 1
    await reload()
  }

  const remembered = recallAppearance()
  if (remembered) show(remembered)
  for (const item of Object.values(ITEMS)) item.watch(() => void reload())
  system.addEventListener('change', () => {
    if (state.appearance) show(state.appearance)
  })
  void reload()

  return {
    getState: () => state,
    subscribe: (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    choose,
  }
}

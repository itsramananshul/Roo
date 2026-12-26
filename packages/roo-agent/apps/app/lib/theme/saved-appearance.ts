import { storage } from '@wxt-dev/storage'
import { type Appearance, parseAppearance, type Theme } from './appearance'
import { readBrowserTheme, setBrowserTheme } from './browser-theme'
import { darkLookStorage, lightLookStorage } from './look-storage'
import { sharedThemeStorage, themeStorage } from './theme-storage'

const ITEMS = {
  theme: themeStorage,
  darkLook: darkLookStorage,
  lightLook: lightLookStorage,
}

const KEYS = {
  theme: ITEMS.theme.key,
  darkLook: ITEMS.darkLook.key,
  lightLook: ITEMS.lightLook.key,
  sharedTheme: sharedThemeStorage.key,
}

interface Saved {
  appearance: Appearance
  /** See sharedThemeStorage. */
  sharedTheme: Theme | null
}

async function readSaved(): Promise<Saved> {
  const [theme, darkLook, lightLook, sharedTheme] = await storage.getItems([
    ITEMS.theme,
    ITEMS.darkLook,
    ITEMS.lightLook,
    sharedThemeStorage,
  ])
  return {
    appearance: parseAppearance({
      theme: theme?.value,
      darkLook: darkLook?.value,
      lightLook: lightLook?.value,
    }),
    sharedTheme: parseAppearance({ theme: sharedTheme?.value }).theme,
  }
}

/** One write, so no other page ever sees the new mode with the old look. */
async function writeSaved(
  values: Partial<Appearance> & { sharedTheme?: Theme },
): Promise<void> {
  const keys = Object.keys(values) as (keyof typeof values)[]
  await storage.setItems(
    keys.map((key) => ({ key: KEYS[key], value: values[key] })),
  )
}

/**
 * One Roo page at a time. Roo's choice and the browser's Mode are two separate
 * values; a page that looked between another page's two writes would take the
 * half-made choice for a change made in the browser.
 */
function inTurn<T>(task: () => Promise<T>): Promise<T> {
  return navigator.locks.request('roo-appearance', task) as Promise<T>
}

/** Brings Roo's choice and the browser's Mode together; the last one set wins. */
async function shareTheme(): Promise<Saved> {
  const [saved, browserTheme] = await Promise.all([
    readSaved(),
    readBrowserTheme(),
  ])
  const { appearance, sharedTheme } = saved
  if (!browserTheme) return saved

  const changedInBrowser = sharedTheme !== null && sharedTheme !== browserTheme
  const theme =
    appearance.theme === null || changedInBrowser
      ? browserTheme
      : appearance.theme
  if (theme !== browserTheme && !(await setBrowserTheme(theme))) return saved
  if (theme !== appearance.theme || theme !== sharedTheme) {
    await writeSaved({ theme, sharedTheme: theme })
  }
  return { appearance: { ...appearance, theme }, sharedTheme: theme }
}

export async function loadAppearance(): Promise<{
  appearance: Appearance
  /** Whether Roo and the browser have one mode between them. */
  modeIsShared: boolean
}> {
  let [saved, browserTheme] = await Promise.all([
    readSaved(),
    readBrowserTheme(),
  ])
  const agrees =
    saved.appearance.theme === browserTheme &&
    saved.sharedTheme === browserTheme
  if (browserTheme && !agrees) saved = await inTurn(shareTheme)
  return {
    appearance: saved.appearance,
    modeIsShared:
      browserTheme !== null && saved.sharedTheme === saved.appearance.theme,
  }
}

export function saveChoice(choice: Partial<Appearance>): Promise<void> {
  return inTurn(async () => {
    const { theme } = choice
    const browserTheme = theme ? await readBrowserTheme() : null
    // Setting it again would redraw every browser window for nothing.
    const isShared =
      theme &&
      browserTheme &&
      (theme === browserTheme || (await setBrowserTheme(theme)))
    await writeSaved(isShared ? { ...choice, sharedTheme: theme } : choice)
  })
}

export function watchSaved(onChange: () => void): void {
  for (const item of Object.values(ITEMS)) item.watch(onChange)
}

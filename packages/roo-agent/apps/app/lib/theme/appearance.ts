/**
 * What Roo's pages look like: the mode, and the light behind the home page and
 * the Roo Assistant panel, chosen separately for dark and light (Settings >
 * Appearance). No storage or React here, because theme-boot runs this before
 * the first paint.
 */
export type Theme = 'light' | 'dark' | 'system'
export type DarkLook = 'glow' | 'neutral' | 'black'
export type LightLook = 'glow' | 'neutral' | 'white'

/** The mode on screen, after "system" has been looked up. */
export type Mode = 'light' | 'dark'

export interface Appearance {
  theme: Theme
  darkLook: DarkLook
  lightLook: LightLook
}

export const APPEARANCE_DEFAULT: Appearance = {
  theme: 'system',
  darkLook: 'glow',
  lightLook: 'glow',
}

const CHOICES: { [K in keyof Appearance]: readonly Appearance[K][] } = {
  theme: ['light', 'dark', 'system'],
  darkLook: ['glow', 'neutral', 'black'],
  lightLook: ['glow', 'neutral', 'white'],
}

const DARK_CLASSES = CHOICES.darkLook.map((look) => `roo-dark-${look}`)
const LIGHT_CLASSES = CHOICES.lightLook.map((look) => `roo-light-${look}`)

export const SYSTEM_DARK_QUERY = '(prefers-color-scheme: dark)'

export function resolveMode(theme: Theme, systemIsDark: boolean): Mode {
  if (theme === 'system') return systemIsDark ? 'dark' : 'light'
  return theme
}

/** Saved values as an appearance; anything missing or unknown is the default. */
export function parseAppearance(saved: unknown): Appearance {
  const values = (saved ?? {}) as Record<string, unknown>
  const pick = <K extends keyof Appearance>(key: K): Appearance[K] =>
    CHOICES[key].find((choice) => choice === values[key]) ??
    APPEARANCE_DEFAULT[key]
  return {
    theme: pick('theme'),
    darkLook: pick('darkLook'),
    lightLook: pick('lightLook'),
  }
}

/** Puts the mode and both looks on <html>, where global.css reads them. */
export function applyAppearance(
  root: HTMLElement,
  appearance: Appearance,
  systemIsDark: boolean,
): void {
  const mode = resolveMode(appearance.theme, systemIsDark)
  root.classList.remove(
    mode === 'dark' ? 'light' : 'dark',
    ...DARK_CLASSES,
    ...LIGHT_CLASSES,
  )
  root.classList.add(
    mode,
    `roo-dark-${appearance.darkLook}`,
    `roo-light-${appearance.lightLook}`,
  )
}

/**
 * A copy in localStorage, which a page can read before its first paint;
 * extension storage only answers later. Extension storage stays the truth.
 */
const REMEMBERED_KEY = 'roo-appearance'

export function recallAppearance(): Appearance | null {
  try {
    const saved = localStorage.getItem(REMEMBERED_KEY)
    return saved ? parseAppearance(JSON.parse(saved)) : null
  } catch {
    return null
  }
}

export function rememberAppearance(appearance: Appearance): void {
  try {
    localStorage.setItem(REMEMBERED_KEY, JSON.stringify(appearance))
  } catch {
    // Without the copy the next page only starts a moment later.
  }
}

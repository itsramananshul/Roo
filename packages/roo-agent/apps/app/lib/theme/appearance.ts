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
  /**
   * Null for someone who never chose. Their pages follow the browser's own
   * Mode, which is Light in a new Roo.
   */
  theme: Theme | null
  darkLook: DarkLook
  lightLook: LightLook
}

export const APPEARANCE_DEFAULT: Appearance = {
  theme: null,
  darkLook: 'glow',
  lightLook: 'glow',
}

const CHOICES = {
  theme: ['light', 'dark', 'system'],
  darkLook: ['glow', 'neutral', 'black'],
  lightLook: ['glow', 'neutral', 'white'],
} satisfies { [K in keyof Appearance]: Appearance[K][] }

const DARK_CLASSES = CHOICES.darkLook.map((look) => `roo-dark-${look}`)
const LIGHT_CLASSES = CHOICES.lightLook.map((look) => `roo-light-${look}`)

/**
 * In a tab or the side panel this is the browser's own Mode, not the
 * computer's. Only the hidden computer-mode page sees the computer's.
 */
export const DARK_QUERY = '(prefers-color-scheme: dark)'

/** The mode to show; null when it takes the computer's and that is unknown. */
export function resolveMode(
  theme: Theme | null,
  browserIsDark: boolean,
  computerIsDark: boolean | null,
): Mode | null {
  if (theme === 'light' || theme === 'dark') return theme
  const isDark = theme === 'system' ? computerIsDark : browserIsDark
  if (isDark === null) return null
  return isDark ? 'dark' : 'light'
}

/** Saved values as an appearance; anything missing or unknown is the default. */
export function parseAppearance(saved: unknown): Appearance {
  const values = (saved ?? {}) as Record<string, unknown>
  const pick = <K extends keyof Appearance>(key: K): Appearance[K] =>
    (CHOICES[key] as Appearance[K][]).find(
      (choice) => choice === values[key],
    ) ?? APPEARANCE_DEFAULT[key]
  return {
    theme: pick('theme'),
    darkLook: pick('darkLook'),
    lightLook: pick('lightLook'),
  }
}

/**
 * Puts the mode and both looks on <html>, where global.css reads them. The
 * browser reads color-scheme for what it draws itself, such as scrollbars.
 */
export function applyAppearance(
  root: HTMLElement,
  appearance: Appearance,
  mode: Mode,
): void {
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
  root.style.colorScheme = mode
}

/** Whether this page has been given a mode and look yet. */
export function hasAppearance(root: HTMLElement): boolean {
  return root.classList.contains('light') || root.classList.contains('dark')
}

/**
 * A copy in localStorage, which a page can read before its first paint;
 * extension storage only answers later. Extension storage stays the truth.
 */
const REMEMBERED_KEY = 'roo-appearance'

function recallAppearance(): Appearance | null {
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

/** Set while Roo and the browser share one mode (see saved-appearance). */
const MODE_IS_SHARED_KEY = 'roo-mode-is-shared'

export function rememberModeIsShared(isShared: boolean): void {
  try {
    if (isShared) localStorage.setItem(MODE_IS_SHARED_KEY, 'true')
    else localStorage.removeItem(MODE_IS_SHARED_KEY)
  } catch {
    // Without it a page can only start a moment in the earlier mode.
  }
}

/**
 * What a page opens with. When the mode is shared and the browser shows
 * another one than remembered, it was changed in the browser's settings while
 * no Roo page was open. So start with the browser's; the saved choice follows.
 */
export function recallForOpening(browserIsDark: boolean): Appearance | null {
  const appearance = recallAppearance()
  if (!appearance || !recallModeIsShared()) return appearance
  const mode = resolveMode(
    appearance.theme,
    browserIsDark,
    recallComputerIsDark(),
  )
  const browserMode = browserIsDark ? 'dark' : 'light'
  return mode === browserMode ? appearance : { ...appearance, theme: null }
}

function recallModeIsShared(): boolean {
  try {
    return localStorage.getItem(MODE_IS_SHARED_KEY) === 'true'
  } catch {
    return false
  }
}

/** The computer's own mode, written by the computer-mode page. */
export const COMPUTER_IS_DARK_KEY = 'roo-computer-is-dark'

export function recallComputerIsDark(): boolean | null {
  try {
    const saved = localStorage.getItem(COMPUTER_IS_DARK_KEY)
    return saved === null ? null : saved === 'true'
  } catch {
    return null
  }
}

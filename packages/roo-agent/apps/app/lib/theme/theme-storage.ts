import { storage } from '@wxt-dev/storage'
import type { Theme } from './appearance'

/**
 * @public
 */
export type { Theme } from './appearance'

/**
 * @public
 */
export const themeStorage = storage.defineItem<Theme>('local:theme')

/**
 * The mode Roo and the browser last had in common. While the browser still has
 * it, Roo's choice is the newer one; when the browser has another, it was
 * changed there since. Missing until the two have been brought together.
 */
export const sharedThemeStorage = storage.defineItem<Theme>('local:sharedTheme')

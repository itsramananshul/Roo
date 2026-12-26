import { storage } from '@wxt-dev/storage'
import { APPEARANCE_DEFAULT, type Theme } from './appearance'

/**
 * @public
 */
export type { Theme } from './appearance'

/**
 * @public
 */
export const themeStorage = storage.defineItem<Theme>('local:theme', {
  fallback: APPEARANCE_DEFAULT.theme,
})

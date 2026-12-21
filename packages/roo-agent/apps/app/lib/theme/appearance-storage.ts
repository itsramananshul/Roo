import { storage } from '@wxt-dev/storage'
import { getRooAdapter } from '@/lib/browser/adapter'
import { BROWSER_PREFS } from '@/lib/browser/prefs'

export type BrowserLook = 'new' | 'classic'

const localLook = storage.defineItem<BrowserLook>('local:rooBrowserLook', {
  fallback: 'new',
})

// Native Views read the profile pref. Extension pages broadcast writes via
// local storage so an already-open composer can repaint without a reload.
export const browserLookStorage = {
  async getValue(): Promise<BrowserLook> {
    const pref = await getRooAdapter()
      .getPref(BROWSER_PREFS.APPEARANCE_LOOK)
      .catch(() => undefined)
    if (pref?.value === 'new' || pref?.value === 'classic') return pref.value
    return localLook.getValue()
  },
  async setValue(look: BrowserLook): Promise<void> {
    const adapter = getRooAdapter()
    const pref = await adapter
      .getPref(BROWSER_PREFS.APPEARANCE_LOOK)
      .catch(() => undefined)
    if (pref && !(await adapter.setPref(BROWSER_PREFS.APPEARANCE_LOOK, look))) {
      throw new Error('Could not save the browser look')
    }
    await localLook.setValue(look)
  },
  watch: localLook.watch,
}

export const compactComposerStorage = storage.defineItem<boolean>(
  'local:rooCompactComposer',
  { fallback: true },
)

export const tabMentionsStorage = storage.defineItem<boolean>(
  'local:rooTabMentions',
  { fallback: true },
)

export const newTabLayoutStorage = storage.defineItem<boolean>(
  'local:rooNewTabLayout',
  { fallback: true },
)

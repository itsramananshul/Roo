import { storage } from '@wxt-dev/storage'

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

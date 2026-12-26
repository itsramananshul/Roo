import { storage } from '@wxt-dev/storage'
import { useEffect, useState } from 'react'
import { APPEARANCE_DEFAULT, type DarkLook, type LightLook } from './appearance'

export const darkLookStorage = storage.defineItem<DarkLook>('local:darkLook', {
  fallback: APPEARANCE_DEFAULT.darkLook,
})

export const lightLookStorage = storage.defineItem<LightLook>(
  'local:lightLook',
  { fallback: APPEARANCE_DEFAULT.lightLook },
)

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
    item.getValue().then(setValue)
    return item.watch((next) => setValue(next ?? fallback))
  }, [item, fallback])

  const save = (next: T) => {
    setValue(next)
    void item.setValue(next)
  }
  return [value, save]
}

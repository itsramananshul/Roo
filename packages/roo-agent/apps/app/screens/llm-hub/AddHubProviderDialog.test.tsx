import { afterEach, beforeEach, expect, it } from 'bun:test'
import {
  dialogState,
  fill,
  pressSubmit,
  removeDialog,
  showDialog,
} from '@/lib/testing/dialog-dom'
import type { LlmHubProvider } from './models'

const { createElement, useState } = await import('react')
const { AddHubProviderDialog } = await import('./AddHubProviderDialog')

const SAVED = { name: 'DeepSeek', url: 'https://chat.deepseek.com' }

let saves: LlmHubProvider[]

function Page({ editing }: { editing: LlmHubProvider | null }) {
  const [open, setOpen] = useState(true)
  return createElement(AddHubProviderDialog, {
    open,
    onOpenChange: setOpen,
    initialValues: editing,
    onSave: async (provider) => {
      saves.push(provider)
    },
  })
}

beforeEach(() => {
  saves = []
})
afterEach(removeDialog)

it('saves an edit once when Update is pressed again while the dialog closes', async () => {
  await showDialog(createElement(Page, { editing: SAVED }))
  await fill('name', 'DeepSeek work')

  await pressSubmit()
  expect(dialogState()).toBe('closed')
  await pressSubmit()

  expect(saves).toEqual([{ ...SAVED, name: 'DeepSeek work' }])
})

import { beforeEach, describe, expect, it, mock } from 'bun:test'
import { BROWSER_PREFS } from '@roo/shared/constants/browser-interface'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { LlmHubProvider } from '@/lib/llm-hub/storage'

let stored: LlmHubProvider[] = []
let selected = 1
let readFails = false
let writeSucceeds = true

mock.module('@/lib/browser/adapter', () => ({
  getRooAdapter: () => ({
    getPref: async (name: string) => {
      if (readFails) throw new Error('unavailable')
      return {
        value:
          name === BROWSER_PREFS.THIRD_PARTY_LLM_SELECTED_PROVIDER
            ? selected
            : stored,
      }
    },
    setPref: async (name: string, value: LlmHubProvider[] | number) => {
      if (!writeSucceeds) return false
      if (name === BROWSER_PREFS.THIRD_PARTY_LLM_SELECTED_PROVIDER) {
        selected = value as number
      } else {
        stored = value as LlmHubProvider[]
      }
      return true
    },
  }),
}))
mock.module('@/lib/getFavicons', () => ({ localFaviconUrl: () => undefined }))

const { useLlmHubProviders } = await import('./llm-hub.hooks')

const chatgpt = { name: 'ChatGPT', url: 'https://chatgpt.com' }
const claude = { name: 'Claude', url: 'https://claude.ai' }
const gemini = { name: 'Gemini', url: 'https://gemini.google.com' }

/** The hook's actions, which read and write the stored list themselves. */
function hub() {
  let result: ReturnType<typeof useLlmHubProviders> | undefined
  const Probe = () => {
    result = useLlmHubProviders()
    return null
  }
  renderToStaticMarkup(createElement(Probe))
  if (!result) throw new Error('hook did not render')
  return result
}

beforeEach(() => {
  stored = [chatgpt, claude, gemini]
  selected = 1
  readFails = false
  writeSucceeds = true
})

describe('keeping the selected chat on the same provider', () => {
  it('lowers the saved position when a provider above it is removed', async () => {
    const { deleteProvider } = hub()
    await deleteProvider(chatgpt)
    expect(stored).toEqual([claude, gemini])
    expect(selected).toBe(0)
  })

  it('leaves the saved position when a provider below it is removed', async () => {
    const { deleteProvider } = hub()
    await deleteProvider(gemini)
    expect(stored).toEqual([chatgpt, claude])
    expect(selected).toBe(1)
  })
})

// The list is a browser pref that another settings tab can change while this
// one shows the old rows, so a row's position says nothing about what is there.
describe('after another tab removed the first provider', () => {
  it('removes the provider that was clicked', async () => {
    const { deleteProvider } = hub()
    stored = [claude, gemini]
    await deleteProvider(claude)
    expect(stored).toEqual([gemini])
  })

  it('edits the provider that was opened', async () => {
    const { saveProvider } = hub()
    stored = [claude, gemini]
    await saveProvider({ ...claude, name: 'Claude work' }, claude)
    expect(stored).toEqual([{ ...claude, name: 'Claude work' }, gemini])
  })
})

describe('when the browser cannot save', () => {
  it('reports it, so the dialog can keep what was typed', async () => {
    writeSucceeds = false
    const { saveProvider } = hub()
    await expect(
      saveProvider({ name: 'Le Chat', url: 'https://chat.mistral.ai' }),
    ).rejects.toThrow()
    expect(stored).toHaveLength(3)
  })

  // Read as an empty list, the add would replace every provider with one.
  it('never overwrites a list it could not read', async () => {
    const { saveProvider } = hub()
    readFails = true
    await expect(
      saveProvider({ name: 'Le Chat', url: 'https://chat.mistral.ai' }),
    ).rejects.toThrow()
    expect(stored).toHaveLength(3)
  })
})

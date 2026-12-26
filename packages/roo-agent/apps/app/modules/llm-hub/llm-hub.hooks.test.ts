import { beforeEach, describe, expect, it, mock } from 'bun:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { LlmHubProvider } from '@/lib/llm-hub/storage'

let stored: LlmHubProvider[] = []
let readFails = false
let writeSucceeds = true

mock.module('@/lib/browser/adapter', () => ({
  getRooAdapter: () => ({
    getPref: async () => {
      if (readFails) throw new Error('unavailable')
      return { value: stored }
    },
    setPref: async (_name: string, value: LlmHubProvider[]) => {
      if (writeSucceeds) stored = value
      return writeSucceeds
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
  readFails = false
  writeSucceeds = true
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

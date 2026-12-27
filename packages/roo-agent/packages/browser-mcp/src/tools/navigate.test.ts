import { describe, expect, it } from 'bun:test'
import type { LoadState } from '@roo/browser-core/core/navigation'
import type { BrowserSession } from '@roo/browser-core/core/session'
import { executeTool } from './framework'
import { navigate } from './navigate'

async function textOf(load: Partial<LoadState>, args: Record<string, string>) {
  const url = 'https://a.test/'
  const done = async () => ({
    complete: true,
    readyState: 'complete',
    url,
    ...load,
  })
  const session = {
    pages: { getInfo: () => ({ url }), refresh: async () => ({ url }) },
    nav: () => ({
      goto: done,
      back: done,
      forward: done,
      reload: done,
    }),
    observe: () => ({ snapshot: async () => ({ text: '- main' }) }),
  } as unknown as BrowserSession
  const result = await executeTool(navigate, { page: 1, ...args }, { session })
  return JSON.stringify(result.content)
}

describe('navigate tells where the page really is', () => {
  it('when nothing was navigated', async () => {
    const text = await textOf({ noHistory: true }, { action: 'forward' })
    expect(text).toContain('no page to go forward to; still on https://a.test/')
    expect(text).not.toContain('navigated (')
  })

  it('when the address failed to load or was a download', async () => {
    const failed = await textOf(
      { failed: 'net::ERR_NAME_NOT_RESOLVED' },
      { url: 'https://nope.test/' },
    )
    expect(failed).toContain('https://nope.test/ could not be loaded')
    expect(failed).toContain('ERR_NAME_NOT_RESOLVED')
    const file = await textOf(
      { download: true },
      { url: 'https://a.test/x.zip' },
    )
    expect(file).toContain('downloads it instead')
  })

  it('without reading a page that did not change again', async () => {
    const url = 'https://a.test/x'
    for (const load of [
      { download: true },
      { failed: 'net::ERR_ABORTED' },
      { noHistory: true },
    ]) {
      expect(await textOf(load, { url })).not.toContain('- main')
    }
    expect(await textOf({}, { url })).toContain('- main')
  })

  it('and stays the same for a normal load', async () => {
    expect(await textOf({}, { url: 'https://a.test/' })).toContain(
      'navigated (url) -> https://a.test/',
    )
  })

  it('does not wait for a snapshot while the page is still loading', async () => {
    const text = await textOf(
      { complete: false, readyState: 'unknown' },
      { url: 'https://a.test/' },
    )
    expect(text).toContain('page still loading')
    expect(text).not.toContain('- main')
  })

  it('says back is waiting on the server instead of naming the old page', async () => {
    const text = await textOf(
      { complete: false, awaitingResponse: true, url: 'https://slow.test/' },
      { action: 'back' },
    )
    expect(text).toContain('the server has not answered yet')
    expect(text).toContain('https://slow.test/')
    expect(text).not.toContain('navigated (back)')
    expect(text).not.toContain('- main')
  })
})

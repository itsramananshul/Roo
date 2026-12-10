import { afterEach, describe, expect, it } from 'bun:test'
import { BROWSER_PREFS } from '@roo/shared/constants/browser-interface'
import { getRooAdapter } from './adapter'

function fakeApi(names: string[]) {
  return {
    getPref: (name: string, callback: (pref: unknown) => void) => {
      names.push(name)
      callback({ key: name, type: 'number', value: 1 })
    },
    getBrowserosVersionNumber: (callback: (version: string) => void) =>
      callback('legacy'),
    getRooVersionNumber: (callback: (version: string) => void) =>
      callback('roo'),
  }
}

afterEach(() => {
  ;(globalThis as { chrome?: unknown }).chrome = undefined
})

describe('RooAdapter', () => {
  it('reads browseros.* prefs through chrome.browserOS on the prebuilt browser', async () => {
    const names: string[] = []
    const { getRooVersionNumber: _, ...legacy } = fakeApi(names)
    globalThis.chrome = { browserOS: legacy, runtime: {} } as never
    await getRooAdapter().getPref(BROWSER_PREFS.MCP_PORT)
    expect(names).toEqual(['browseros.server.mcp_port'])
    expect(await getRooAdapter().getRooVersion()).toBe('legacy')
  })

  it("reads roo.* prefs through chrome.roo on Roo's own browser build", async () => {
    const names: string[] = []
    globalThis.chrome = { roo: fakeApi(names), runtime: {} } as never
    await getRooAdapter().getPref(BROWSER_PREFS.MCP_PORT)
    expect(names).toEqual(['roo.server.mcp_port'])
    expect(await getRooAdapter().getRooVersion()).toBe('roo')
  })
})

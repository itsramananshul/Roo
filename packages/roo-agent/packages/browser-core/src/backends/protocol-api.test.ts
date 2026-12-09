import { describe, expect, it } from 'bun:test'
import { createProtocolApi } from '@roo/cdp-protocol/create-api'

function recordingApi() {
  const sent: string[] = []
  const api = createProtocolApi(
    async (method) => {
      sent.push(method)
    },
    () => () => {},
  ) as unknown as Record<string, Record<string, unknown>>
  return { api, sent }
}

describe('CDP protocol API', () => {
  // Logging an object that held the CDP backend used to send
  // `Accessibility.toJSON`, `Ads.toJSON`, … for every domain; each timed out
  // unhandled and the server crashed mid-task.
  it('sends nothing when the API is serialized or awaited', async () => {
    const { api, sent } = recordingApi()
    JSON.stringify(api)
    await Promise.resolve(api.DOM)
    expect(api.DOM?.toJSON).toBeUndefined()
    expect(api.DOM?.then).toBeUndefined()
    expect(sent).toEqual([])
  })

  it('still sends real commands', async () => {
    const { api, sent } = recordingApi()
    const page = api.Page as { enable: () => Promise<void> }
    await page.enable()
    expect(sent).toEqual(['Page.enable'])
  })
})

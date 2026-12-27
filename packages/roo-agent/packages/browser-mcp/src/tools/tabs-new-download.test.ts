import { describe, expect, it } from 'bun:test'
import type { BrowserSession } from '@roo/browser-core/core/session'
import { downloadsOf } from './downloads-tracker'
import { executeTool, type ToolResult } from './framework'
import { tabs } from './tabs'

type Handler = (event: Record<string, unknown>) => void

function fakeBrowser() {
  const handlers = new Map<string, Handler[]>()
  return {
    fire(event: string, payload: Record<string, unknown>) {
      for (const handler of handlers.get(event) ?? []) handler(payload)
    },
    domain: {
      on(event: string, handler: Handler) {
        handlers.set(event, [...(handlers.get(event) ?? []), handler])
      },
      async setDownloadBehavior() {},
      async cancelDownload() {},
    },
  }
}

function textOf(result: ToolResult) {
  return result.content
    .map((item) => (item.type === 'text' ? item.text : ''))
    .join('\n')
}

describe('tabs new on a link that downloads', () => {
  it('reports the download instead of a page that does not exist', async () => {
    const browser = fakeBrowser()
    const session = {
      protocol: { Browser: browser.domain },
      connectionEpoch: () => 0,
      pages: {
        newPage: async () => {
          setTimeout(
            () =>
              browser.fire('downloadWillBegin', {
                guid: 'g1',
                url: 'http://127.0.0.1:9/file.zip',
                frameId: 'frame',
                suggestedFilename: 'file.zip',
              }),
            10,
          )
          throw new Error(
            'Tab 42 not found after creation (it may have closed at once, for example after starting a download).',
          )
        },
        list: async () => [],
        getInfo: () => undefined,
        refresh: async () => undefined,
      },
    } as unknown as BrowserSession

    const result = await executeTool(
      tabs,
      { action: 'new', url: 'http://127.0.0.1:9/file.zip' },
      { session },
    )

    expect(result.isError).toBeFalsy()
    expect(textOf(result)).toContain('Download started: "file.zip"')
    expect(textOf(result)).not.toContain('opened page')
    expect(
      downloadsOf(session)
        ?.list()
        .map((record) => record.guid),
    ).toEqual(['g1'])
  })
})

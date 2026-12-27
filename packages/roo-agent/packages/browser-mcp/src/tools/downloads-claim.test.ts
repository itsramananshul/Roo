import { afterEach, describe, expect, it } from 'bun:test'
import type { BrowserSession } from '@roo/browser-core/core/session'
import { downloads } from './downloads'
import { downloadTiming } from './downloads-tracker'
import { executeTool } from './framework'

type Handler = (event: Record<string, unknown>) => void

function setup() {
  const handlers = new Map<string, Handler[]>()
  const fire = (event: string, payload: Record<string, unknown>) => {
    for (const handler of handlers.get(event) ?? []) handler(payload)
  }
  const session = {
    protocol: {
      Browser: {
        on(event: string, handler: Handler) {
          handlers.set(event, [...(handlers.get(event) ?? []), handler])
        },
        async setDownloadBehavior() {},
        async cancelDownload() {},
      },
    },
    connectionEpoch: () => 0,
    pages: {},
  } as unknown as BrowserSession
  return { session, fire }
}

const text = (result: { content?: unknown }) =>
  (result.content as Array<{ text?: string }>).map((c) => c.text).join('\n')

describe('downloads wait collects the oldest uncollected download', () => {
  const stallMs = downloadTiming.stallCheckInMs
  afterEach(() => {
    downloadTiming.stallCheckInMs = stallMs
  })

  it('returns downloads that finished before the wait, oldest first, once each', async () => {
    const { session, fire } = setup()
    // First call enables events on the tracker.
    await executeTool(downloads, { action: 'list' }, { session })
    for (const guid of ['a', 'b']) {
      fire('downloadWillBegin', {
        guid,
        url: 'u',
        suggestedFilename: `${guid}.csv`,
      })
      fire('downloadProgress', {
        guid,
        state: 'completed',
        filePath: `/tmp/${guid}.csv`,
      })
    }
    const first = await executeTool(downloads, { action: 'wait' }, { session })
    expect(text(first)).toContain('a.csv')
    const second = await executeTool(downloads, { action: 'wait' }, { session })
    expect(text(second)).toContain('b.csv')
    const listed = await executeTool(downloads, { action: 'list' }, { session })
    expect(text(listed)).toContain('[collected]')
  })

  it('returns a finished download before an older stalled one', async () => {
    downloadTiming.stallCheckInMs = 100
    const { session, fire } = setup()
    await executeTool(downloads, { action: 'list' }, { session })
    fire('downloadWillBegin', {
      guid: 'stuck',
      url: 'u',
      suggestedFilename: 'stuck.iso',
    })
    await Bun.sleep(150)
    fire('downloadWillBegin', {
      guid: 'late',
      url: 'u',
      suggestedFilename: 'late.bin',
    })
    fire('downloadProgress', {
      guid: 'late',
      state: 'completed',
      filePath: '/tmp/late.bin',
    })
    const result = await executeTool(downloads, { action: 'wait' }, { session })
    expect(text(result)).toContain('late.bin')
  })

  it('waits for the next download when every earlier one was collected', async () => {
    const { session, fire } = setup()
    await executeTool(downloads, { action: 'list' }, { session })
    const pending = executeTool(downloads, { action: 'wait' }, { session })
    await Bun.sleep(10)
    fire('downloadWillBegin', {
      guid: 'c',
      url: 'u',
      suggestedFilename: 'c.pdf',
    })
    fire('downloadProgress', {
      guid: 'c',
      state: 'completed',
      filePath: '/tmp/c.pdf',
    })
    expect(text(await pending)).toContain('c.pdf')
  })
})

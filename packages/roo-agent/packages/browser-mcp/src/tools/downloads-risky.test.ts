import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { BrowserSession } from '@roo/browser-core/core/session'
import { download } from './download'
import { downloads } from './downloads'
import { DownloadTracker, downloadTiming } from './downloads-tracker'
import { executeTool } from './framework'
import {
  createBrowserOutputFileAccess,
  withBrowserOutputFileAccess,
} from './output-file'

type Handler = (event: Record<string, unknown>) => void

let dir: string
let previousRooDir: string | undefined
const heldAfterMs = downloadTiming.heldAfterMs

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'roo-risky-downloads-'))
  previousRooDir = process.env.ROO_DIR
  process.env.ROO_DIR = dir
  downloadTiming.heldAfterMs = 20
})

afterEach(() => {
  if (previousRooDir === undefined) delete process.env.ROO_DIR
  else process.env.ROO_DIR = previousRooDir
  downloadTiming.heldAfterMs = heldAfterMs
  rmSync(dir, { recursive: true, force: true })
})

/** A browser with one download, `setup.exe`, driven by the test. */
function setup(options: { keep?: (guid: string) => boolean } = {}) {
  const handlers = new Map<string, Handler[]>()
  const calls: string[] = []
  const path = join(dir, 'setup.exe')
  const fire = (event: string, payload: Record<string, unknown>) => {
    for (const handler of handlers.get(event) ?? []) handler(payload)
  }
  const begin = () =>
    fire('downloadWillBegin', {
      guid: 'g',
      url: 'https://example.com/setup.exe',
      suggestedFilename: 'setup.exe',
    })
  const progress = (state: string, receivedBytes: number, filePath?: string) =>
    fire('downloadProgress', {
      guid: 'g',
      state,
      receivedBytes,
      totalBytes: 10,
      ...(filePath && { filePath }),
    })
  const complete = () => {
    writeFileSync(path, 'harmless')
    progress('completed', 10, path)
  }
  const protocol = {
    Browser: {
      on: (event: string, handler: Handler) =>
        handlers.set(event, [...(handlers.get(event) ?? []), handler]),
      setDownloadBehavior: async () => {},
      cancelDownload: async () => {
        calls.push('cancel')
        progress('canceled', 0)
      },
      keepDownload: async ({ guid }: { guid: string }) => {
        calls.push('keep')
        // What a browser from before the command answers.
        if (!options.keep)
          throw new Error("'Browser.keepDownload' wasn't found")
        return { kept: options.keep(guid) }
      },
    },
  }
  const session = {
    protocol,
    connectionEpoch: () => 0,
    input: () => ({
      click: async () => {
        begin()
        complete()
      },
    }),
    pages: {},
  } as unknown as BrowserSession
  const tracker = new DownloadTracker(
    protocol.Browser as never,
    () => 0,
    () => undefined,
  )
  return { session, tracker, begin, progress, complete, calls, path }
}

const textOf = (result: { content: unknown }) =>
  (result.content as { text?: string }[]).map((item) => item.text).join('\n')

describe('discarding a download', () => {
  it('cancels one that is still arriving', async () => {
    const { tracker, begin, calls } = setup()
    begin()
    expect(await tracker.discard('g')).toBe('removed')
    expect(calls).toEqual(['cancel'])
    expect(tracker.get('g')?.state).toBe('canceled')
  })

  it('deletes one that already finished', async () => {
    const { tracker, begin, complete, path } = setup()
    begin()
    complete()
    expect(existsSync(path)).toBe(true)
    expect(await tracker.discard('g')).toBe('removed')
    expect(existsSync(path)).toBe(false)
    expect(tracker.get('g')).toMatchObject({ state: 'canceled' })
    expect(tracker.get('g')?.filePath).toBeUndefined()
  })
})

describe('a file that is not the downloaded one', () => {
  it('stays, although it has the name of the refused download', async () => {
    const { tracker, begin, complete, path } = setup()
    begin()
    complete()
    rmSync(path)
    writeFileSync(path, "the user's")
    expect(await tracker.discard('g')).toBe('kept')
    expect(readFileSync(path, 'utf8')).toBe("the user's")
  })

  it('stays when the user has changed it since', async () => {
    const { tracker, begin, complete, path } = setup()
    begin()
    complete()
    utimesSync(path, new Date(), new Date(Date.now() + 5_000))
    expect(await tracker.discard('g')).toBe('kept')
    expect(existsSync(path)).toBe(true)
  })

  it('is nothing to delete when the user has moved it away', async () => {
    const { tracker, begin, complete, path } = setup()
    begin()
    complete()
    rmSync(path)
    expect(await tracker.discard('g')).toBe('removed')
  })
})

describe('a file the user is being asked about', () => {
  for (const when of ['before', 'after'] as const) {
    it(`cannot be opened until the yes (asked ${when} it arrived)`, async () => {
      const { tracker, begin, complete, path } = setup()
      begin()
      if (when === 'before') await tracker.setAside('g')
      complete()
      if (when === 'after') await tracker.setAside('g')
      const record = await tracker.waitForFinish('g')
      expect(readdirSync(dir)).toEqual(['setup.exe.unconfirmed'])
      expect(record.filePath).toBe(`${path}.unconfirmed`)

      await tracker.putBack('g')
      expect(readdirSync(dir)).toEqual(['setup.exe'])
      expect(record.filePath).toBe(path)
      expect(await tracker.discard('g')).toBe('removed')
      expect(readdirSync(dir)).toEqual([])
    })
  }

  it('leaves its name free for a file of the user', async () => {
    const { tracker, begin, complete, path } = setup()
    begin()
    complete()
    await tracker.setAside('g')
    writeFileSync(path, "the user's")
    await tracker.putBack('g')
    expect(readFileSync(path, 'utf8')).toBe("the user's")
    expect(tracker.get('g')?.filePath).toBe(join(dir, 'setup (1).exe'))
    expect(await tracker.discard('g')).toBe('removed')
    expect(readdirSync(dir)).toEqual(['setup.exe'])
  })

  it('is deleted under its other name after a no', async () => {
    const { tracker, begin, complete, path } = setup()
    begin()
    complete()
    await tracker.setAside('g')
    writeFileSync(path, "the user's")
    expect(await tracker.discard('g')).toBe('removed')
    expect(readdirSync(dir)).toEqual(['setup.exe'])
  })
})

describe('a download the browser holds behind its own warning', () => {
  it('is released where the browser can do that', async () => {
    const fixture = setup({ keep: () => true })
    fixture.begin()
    fixture.progress('inProgress', 10)
    fixture.tracker.release('g')
    await Bun.sleep(5)
    expect(fixture.calls).toEqual(['keep'])
    fixture.complete()
    await Bun.sleep(40)
    expect(fixture.tracker.get('g')).toMatchObject({ state: 'completed' })
    expect(fixture.tracker.get('g')?.held).toBeFalsy()
  })

  it('is asked for again when the warning comes late', async () => {
    let asked = 0
    const fixture = setup({ keep: () => ++asked > 1 })
    fixture.begin()
    fixture.progress('inProgress', 5)
    fixture.tracker.release('g')
    await Bun.sleep(5)
    fixture.progress('inProgress', 10)
    await Bun.sleep(40)
    expect(asked).toBe(2)
  })

  it('ends a wait at once, with what to do, where the browser cannot', async () => {
    const fixture = setup()
    await executeTool(downloads, { action: 'list' }, fixture)
    const { downloadsOf } = await import('./downloads-tracker')
    fixture.begin()
    fixture.progress('inProgress', 10)
    downloadsOf(fixture.session)?.release('g')
    const result = await executeTool(
      downloads,
      { action: 'wait', guid: 'g' },
      fixture,
    )
    expect(textOf(result)).toContain('Keep')
    expect(textOf(result)).toContain('`download`')
  })

  it('is never released unasked, after a no, or once it is over', async () => {
    const unasked = setup({ keep: () => true })
    const held: string[] = []
    unasked.tracker.onHeld((record) => held.push(record.guid))
    unasked.begin()
    unasked.progress('inProgress', 10)
    await Bun.sleep(40)
    expect(held).toEqual(['g'])
    expect(unasked.calls).toEqual([])
    await unasked.tracker.discard('g')
    await unasked.tracker.release('g')
    expect(unasked.calls).toEqual(['cancel'])

    const finished = setup({ keep: () => true })
    finished.begin()
    finished.complete()
    expect(await finished.tracker.release('g')).toBe(false)
    expect(await finished.tracker.release('unknown')).toBe(false)
    expect(finished.calls).toEqual([])
  })

  it('does not take a slow transfer for a held one', async () => {
    const fixture = setup()
    fixture.begin()
    fixture.progress('inProgress', 5)
    fixture.tracker.release('g')
    await Bun.sleep(50)
    expect(fixture.tracker.get('g')?.held).toBeFalsy()
  })
})

describe('a refused download', () => {
  const refusal = 'setup.exe was not downloaded.'

  it('gives `download` neither the path nor access to the file', async () => {
    const { session, path } = setup()
    const access = createBrowserOutputFileAccess()
    const result = await withBrowserOutputFileAccess(access, () =>
      executeTool(
        download,
        { page: 1, ref: 'e1' },
        { session, downloadRefusal: async () => refusal },
      ),
    )
    expect(result.isError).toBe(true)
    expect(textOf(result)).toContain(refusal)
    expect(textOf(result)).not.toContain(path)
    expect(await access.paths.has(path)).toBe(false)
  })

  it('gives `downloads wait` the reason instead of the path', async () => {
    const fixture = setup()
    await executeTool(downloads, { action: 'list' }, fixture)
    fixture.begin()
    fixture.complete()
    const result = await executeTool(
      downloads,
      { action: 'wait' },
      { ...fixture, downloadRefusal: async () => refusal },
    )
    expect(result.isError).toBe(true)
    expect(textOf(result)).toContain(refusal)
    expect(textOf(result)).not.toContain(fixture.path)
  })
})

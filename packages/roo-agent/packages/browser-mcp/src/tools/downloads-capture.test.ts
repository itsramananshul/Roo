import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import type { BrowserSession } from '@roo/browser-core/core/session'
import type { Cause } from '@roo/browser-core/core/tab-journal'
import { leftDownloadsTiming } from './capture-notes'
import { download } from './download'
import { downloads } from './downloads'
import { downloadsOf, downloadTiming } from './downloads-tracker'
import { executeTool } from './framework'
import {
  createBrowserOutputFileAccess,
  withBrowserOutputFileAccess,
} from './output-file'

type Handler = (event: Record<string, unknown>) => void

const timing = { ...downloadTiming }
const leftTiming = { ...leftDownloadsTiming }
const caller = { id: 'agent', label: 'agent run' }
const BY_AGENT: Cause = { by: 'agent', agentId: 'agent' }
let dir: string
let hisFolder: string
let previousRooDir: string | undefined

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'roo-capture-'))
  hisFolder = join(dir, 'his folder')
  mkdirSync(hisFolder)
  previousRooDir = process.env.ROO_DIR
  process.env.ROO_DIR = dir
  downloadTiming.captureMs = 30
  Object.assign(leftDownloadsTiming, { retryMs: 20, tries: 20 })
})

afterEach(() => {
  if (previousRooDir === undefined) delete process.env.ROO_DIR
  else process.env.ROO_DIR = previousRooDir
  Object.assign(downloadTiming, timing)
  Object.assign(leftDownloadsTiming, leftTiming)
  rmSync(dir, { recursive: true, force: true })
})

/** A browser that saves where it is told, else in the folder he has set. */
function setup(onClick: () => void = () => {}) {
  const handlers = new Map<string, Handler>()
  const causes = new Map<string, Cause>()
  let folder = hisFolder
  let behavior = 'default'
  const session = {
    protocol: {
      Browser: {
        on: (event: string, handler: Handler) => handlers.set(event, handler),
        setDownloadBehavior: async (params: {
          behavior?: string
          downloadPath?: string
        }) => {
          behavior = params.behavior ?? 'default'
          folder = params.downloadPath ?? hisFolder
        },
      },
    },
    downloadCauses: {
      causeOf: async (guid: string) => {
        await Bun.sleep(5)
        return causes.get(guid)
      },
    },
    connectionEpoch: () => 0,
    input: () => ({ click: async () => onClick() }),
    // A page without a tab number has nobody to belong to.
    pages: { getInfo: () => ({}) },
  } as unknown as BrowserSession
  const tracker = downloadsOf(session)
  if (!tracker) throw new Error('no tracker')
  tracker.folderOfUser = async () => hisFolder
  /** Begins a download; the result finishes it. */
  const begin = (name: string, cause: Cause, guid = name) => {
    causes.set(guid, cause)
    handlers.get('downloadWillBegin')?.({
      guid,
      url: `https://files.example/${name}`,
      suggestedFilename: name,
    })
    const savedName = behavior === 'allowAndName' ? guid : name
    const filePath = join(folder, savedName)
    return Object.assign(
      () => {
        if (behavior === 'allow' && Buffer.byteLength(name) > 240) {
          handlers.get('downloadProgress')?.({
            guid,
            state: 'canceled',
            receivedBytes: 0,
            totalBytes: 1,
          })
          return
        }
        writeFileSync(filePath, name)
        handlers.get('downloadProgress')?.({
          guid,
          state: 'completed',
          receivedBytes: 1,
          totalBytes: 1,
          filePath,
        })
      },
      { filePath },
    )
  }
  return { session, tracker, begin, folder: () => folder }
}

const notes = () => {
  const folder = join(dir, 'tool-output')
  return readdirSync(folder).filter((name) => name.startsWith('arriving-'))
}

const pathOf = (result: { structuredContent?: unknown }) =>
  (result.structuredContent as { path?: string }).path ?? ''

describe('while `download` waits for its file', () => {
  it('puts his file in the folder he has set, and the own one in its own', async () => {
    const t = setup(() => {
      t.begin('his.pdf', { by: 'user' })()
      t.begin('unclear.pdf', { by: 'unclear', agentId: 'agent' })()
      t.begin('other.pdf', { by: 'agent', agentId: 'other' })()
      t.begin('own.pdf', BY_AGENT)()
    })
    const result = await executeTool(
      download,
      { page: 1, ref: 'e1' },
      { session: t.session, caller },
    )
    expect(pathOf(result)).toEndWith('/own.pdf')
    expect(pathOf(result)).not.toStartWith(hisFolder)
    for (const other of ['his.pdf', 'unclear.pdf', 'other.pdf']) {
      await t.tracker.waitForFinish(other)
    }
    expect(readdirSync(hisFolder).sort()).toEqual([
      'his.pdf',
      'other.pdf',
      'unclear.pdf',
    ])
    expect(notes()).toEqual([])
  })

  it('has its folder set only for a moment, and fetches a late file', async () => {
    const t = setup(() => {
      setTimeout(() => {
        expect(t.folder()).toBe(hisFolder)
        t.begin('his.pdf', { by: 'user' })()
        t.begin('own.pdf', BY_AGENT)()
      }, 60)
    })
    const result = await executeTool(
      download,
      { page: 1, ref: 'e1' },
      { session: t.session, caller },
    )
    expect(pathOf(result)).not.toStartWith(hisFolder)
    expect(readFileSync(pathOf(result), 'utf8')).toBe('own.pdf')
    await t.tracker.waitForFinish('his.pdf')
    expect(readdirSync(hisFolder)).toEqual(['his.pdf'])
    expect(notes()).toEqual([])
  })

  it('gives his file back after the server has died meanwhile', async () => {
    let finish = () => {}
    let savedPath = ''
    const t = setup(() => {
      const begun = t.begin('his.pdf', { by: 'user' }, 'guid-his')
      savedPath = begun.filePath
      finish = begun
    })
    const stop = new AbortController()
    const waiting = executeTool(
      download,
      { page: 1, ref: 'e1' },
      { session: t.session, caller, signal: stop.signal },
    ).catch(() => undefined)
    while (!existsSync(join(dir, 'tool-output')) || notes().length === 0) {
      await Bun.sleep(1)
    }
    const [name] = notes()
    const file = join(dir, 'tool-output', name)
    const note = JSON.parse(readFileSync(file, 'utf8')) as {
      path: string
      name?: string
    }
    expect(note.path).toBe(savedPath)
    stop.abort()
    await waiting
    // The same server looks after it itself.
    await setup().tracker.returnLeftDownloads()
    expect(notes()).toEqual([name])
    // Another one finds the note of a process that is gone.
    const gone = Bun.spawnSync(['true']).pid
    writeFileSync(file, JSON.stringify({ ...note, pid: gone }))
    const partial = `${savedPath}.crdownload`
    writeFileSync(partial, '')
    const returned = setup().tracker.returnLeftDownloads()
    await Bun.sleep(30)
    expect(notes()).toEqual([name])
    rmSync(partial)
    writeFileSync(savedPath, 'his')
    await returned
    expect(readFileSync(join(hisFolder, 'his.pdf'), 'utf8')).toBe('his')
    expect(notes()).toEqual([])
    void finish
  })
})

describe('a suggested name too long for the filesystem', () => {
  it('saves the download under a shortened name', async () => {
    const longName = `${'a'.repeat(249)}.pdf`
    const t = setup(() => {
      t.begin(longName, BY_AGENT, 'guid-long')()
    })
    const result = await executeTool(
      download,
      { page: 1, ref: 'e1' },
      { session: t.session, caller },
    )
    expect(result.isError).toBeFalsy()
    const path = pathOf(result)
    expect(Buffer.byteLength(basename(path))).toBeLessThanOrEqual(200)
    expect(basename(path)).toEndWith('.pdf')
    expect(readFileSync(path, 'utf8')).toBe(longName)
  })

  it('keeps a downloadable name on every system', async () => {
    const { safeDownloadName } = await import('./downloaded-file')
    expect(safeDownloadName('aux.txt')).toBe('aux-file.txt')
    expect(safeDownloadName('CON')).toBe('CON-file')
    expect(safeDownloadName('report:final?.pdf')).toBe('report-final-.pdf')
    expect(safeDownloadName('.hidden ')).toBe('hidden')
    expect(safeDownloadName('..')).toBe('download')
  })
})

describe("the agent's own files", () => {
  /** What `download` or `downloads wait` lets the agent read and send. */
  async function granted(agentId: string | undefined, late: boolean) {
    const t = setup(() => {
      const finish = t.begin('own.pdf', BY_AGENT)
      if (late) setTimeout(finish, 60)
      else finish()
    })
    const access = createBrowserOutputFileAccess()
    const ctx = {
      session: t.session,
      caller,
      downloadRefusal: async () => {
        const record = t.tracker.get('own.pdf')
        if (record) record.agentId = agentId
        return undefined
      },
    }
    await withBrowserOutputFileAccess(access, async () => {
      await executeTool(
        download,
        { page: 1, ref: 'e1' },
        { ...ctx, ...(late && { callBudgetMs: 30 }) },
      )
      if (late) {
        const wait = { action: 'wait', guid: 'own.pdf' }
        await executeTool(downloads, wait, ctx)
      }
    })
    return access.paths.size
  }

  it('are only those the server has passed for this agent', async () => {
    for (const late of [false, true]) {
      expect(await granted('agent', late)).toBe(1)
      expect(await granted('other', late)).toBe(0)
      expect(await granted(undefined, late)).toBe(0)
    }
  })
})

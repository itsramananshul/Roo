import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  createBrowserOutputFileAccess,
  noteOutputSource,
  recordBrowserOutputFile,
  withBrowserOutputFileAccess,
} from '@roo/browser-mcp/output-file'
import { AskUserBroker } from '../../../src/lib/ask-user/ask-user-broker'
import { rememberAttachedFile } from '../../../src/lib/page-access/attached-files'
import {
  PageAccess,
  type PageAccessTurn,
} from '../../../src/lib/page-access/page-access'
import { buildFilesystemToolSet } from '../../../src/tools/filesystem/build-toolset'
import { sandboxWorkspacePath } from '../../../src/tools/sandbox/workspace'

const SETTINGS =
  'chrome-extension://iabchgbhjfnkjmbmhcncfjmjbdiomica/app.html#/settings'
const HOSTS = 'file:///etc/hosts'

let broker: AskUserBroker
let access: PageAccess
let root: string

beforeEach(() => {
  broker = new AskUserBroker()
  access = new PageAccess(broker)
  root = realpathSync(mkdtempSync(join(tmpdir(), 'page-access-')))
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

function gate(turn: Partial<PageAccessTurn> = {}) {
  return access.gate({
    conversationId: 'chat',
    runId: 'run-1',
    runStartedAt: 0,
    attachedUrls: [],
    ...turn,
  })
}

async function answer(approved: boolean, text?: string) {
  for (let i = 0; i < 200 && broker.list().length === 0; i++) await Bun.sleep(5)
  const [request] = broker.list()
  expect(request?.kind).toBe('approval')
  expect(request?.conversationId).toBe('chat')
  broker.answer(request?.id ?? '', { approved, text })
  return request
}

describe('PageAccess', () => {
  it('asks once per task and remembers a yes until the run ends', async () => {
    const first = gate().admit(HOSTS)
    const request = await answer(true, 'only look')
    expect(request?.question).toContain('hosts')
    expect(await first).toBe('only look')

    await gate().admit(`${HOSTS}#again`)
    expect(broker.list()).toEqual([])

    const next = gate({ runId: 'run-2' }).admit(HOSTS)
    await answer(true)
    await next
  })

  it('refuses after a no without asking again in the same run', async () => {
    const first = gate().admit(HOSTS)
    first.catch(() => {})
    await answer(false, 'private')
    await expect(first).rejects.toThrow(/said no.*private/)
    await expect(gate().admit(HOSTS)).rejects.toThrow(/said no/)
    expect(broker.list()).toEqual([])
  })

  it('treats a yes for one file as a yes for that file only', async () => {
    const first = gate().admit(HOSTS)
    await answer(true)
    await first
    const other = gate().admit('file:///etc/passwd')
    other.catch(() => {})
    await answer(false)
    await expect(other).rejects.toThrow(/passwd/)
  })

  it("asks once for all of Roo's own pages", async () => {
    const first = gate().admit(SETTINGS)
    const request = await answer(true)
    expect(request?.question).toContain('settings')
    await first
    await gate().admit('chrome://roo/settings')
    await gate().admit('chrome://newtab/', { purpose: 'change' })
    expect(broker.list()).toEqual([])
  })

  it('hands back while the question is open and takes a late answer', async () => {
    const early = gate().admit(HOSTS, { budgetMs: 1 })
    await expect(early).rejects.toThrow(/not answered yet.*ask_user_wait/)
    const [open] = broker.list()
    await expect(gate().admit(HOSTS, { budgetMs: 1 })).rejects.toThrow(open?.id)
    expect(broker.list()).toHaveLength(1)

    const waited = broker.wait(open?.id ?? '')
    broker.answer(open?.id ?? '', { approved: true })
    await waited
    await gate().admit(HOSTS)
  })

  it('opens nothing when the question is closed or the run is stopped', async () => {
    const closed = gate().admit(HOSTS)
    closed.catch(() => {})
    await Bun.sleep(5)
    broker.withdrawConversation('chat')
    await expect(closed).rejects.toThrow(/without an answer/)

    const stop = new AbortController()
    const stopped = gate({ signal: stop.signal }).admit(HOSTS)
    stopped.catch(() => {})
    await Bun.sleep(5)
    stop.abort()
    await expect(stopped).rejects.toMatchObject({ name: 'AbortError' })
    expect(broker.list()).toEqual([])
  })

  it('keeps attached files and the chosen folder free of questions', async () => {
    const workspaceDir = join(root, 'work')
    mkdirSync(join(workspaceDir, 'sub'), { recursive: true })
    writeFileSync(join(workspaceDir, 'sub', 'in.html'), '')
    writeFileSync(join(root, 'outside.txt'), '')
    symlinkSync(join(root, 'outside.txt'), join(workspaceDir, 'link.txt'))
    const url = (path: string) => pathToFileURL(path).href

    await gate({ attachedUrls: [HOSTS] }).admit(HOSTS)
    // A later message in the same conversation still has the file.
    await gate({ runId: 'run-2' }).admit(HOSTS)
    const turn = { workspaceDir }
    await gate(turn).admit(url(join(workspaceDir, 'sub', 'in.html')))
    await gate(turn).admit(url(workspaceDir))
    expect(broker.list()).toEqual([])

    for (const outside of [
      url(join(root, 'outside.txt')),
      `${url(workspaceDir)}/../outside.txt`,
      `${url(workspaceDir)}-other/file.txt`,
      url(join(workspaceDir, 'link.txt')),
    ]) {
      await expect(
        gate({ ...turn, runId: outside }).admit(outside, { budgetMs: 1 }),
        outside,
      ).rejects.toThrow(/not answered yet/)
    }
  })

  it("does not free Roo's own pages because the chat started on one", async () => {
    await expect(
      gate({ attachedUrls: [SETTINGS] }).admit(SETTINGS, { budgetMs: 1 }),
    ).rejects.toThrow(/not answered yet/)
  })

  it('counts the frames of a saved page as part of it, and no others', async () => {
    const page = 'file:///docs/trip.html'
    await gate().admit('file:///docs/trip_files/map.html', { embeddedIn: page })
    await expect(
      gate().admit('file:///docs/taxes.html', {
        embeddedIn: page,
        budgetMs: 1,
      }),
    ).rejects.toThrow(/not answered yet/)
  })

  it('opens a link only where the user was told it leads', async () => {
    const [notes, secret] = ['notes.txt', 'secret.txt'].map((name) => {
      writeFileSync(join(root, name), '')
      return join(root, name)
    })
    const link = join(root, 'link.txt')
    symlinkSync(notes, link)
    const opening = gate().admit(pathToFileURL(link).href)
    for (let i = 0; i < 200 && broker.list().length === 0; i++) {
      await Bun.sleep(5)
    }
    rmSync(link)
    symlinkSync(secret, link)
    expect((await answer(true))?.question).toEndWith(`\n${notes}`)
    expect((await answer(false))?.question).toEndWith(`\n${secret}`)
    await expect(opening).rejects.toThrow(`no to opening ${secret}`)
  })

  it('is done with a link that goes back and forth between allowed files', async () => {
    const files = ['a.txt', 'b.txt', 'secret.txt'].map((name) => {
      writeFileSync(join(root, name), '')
      return join(root, name)
    })
    const link = join(root, 'link.txt')
    const lead = (to: string) => {
      rmSync(link, { force: true })
      symlinkSync(to, link)
    }
    let looks = 0
    let next = (look: number) => files[look % 2]
    const turn: PageAccessTurn = {
      conversationId: 'chat',
      runId: 'run-1',
      runStartedAt: 0,
      attachedUrls: [],
      // Read once each time the link is followed.
      get workspaceDir() {
        looks += 1
        if (looks > 20) throw new Error('it never ends')
        lead(next(looks))
        return undefined
      },
    }
    for (const file of files.slice(0, 2)) {
      const allowed = gate().admit(pathToFileURL(file).href)
      await answer(true)
      await allowed
    }

    lead(files[0])
    await access.gate(turn).admit(pathToFileURL(link).href)
    expect(looks).toBeLessThan(5)
    expect(broker.list()).toEqual([])

    // A third file is still asked about.
    looks = 0
    lead(files[0])
    next = (look) => files[look % 3]
    const opening = access.gate(turn).admit(pathToFileURL(link).href)
    expect((await answer(false))?.question).toEndWith(`\n${files[2]}`)
    await expect(opening).rejects.toThrow(`no to opening ${files[2]}`)
  })

  describe('files a local page shows', () => {
    const url = (...path: string[]) => pathToFileURL(join(root, ...path)).href
    const shown = (urls: string[], turn: Partial<PageAccessTurn> = {}) =>
      gate(turn).admitShown(urls, { pages: [url('a.html')], budgetMs: 1000 })

    it('asks once for all of them, by name', async () => {
      const files = [url('b.png'), url('c.svg')]
      const asking = shown(files)
      expect((await answer(true))?.question).toBe(
        `May the agent also see these 2 files on your computer? The page it opened shows them. It can then read them until this reply is finished.\n${join(root, 'b.png')}\n${join(root, 'c.svg')}`,
      )
      expect(await asking).toEqual({ refused: [] })
      expect(await shown(files)).toEqual({ refused: [] })
      // It may read them now, but nobody said that it may send them.
      await gate().admit(files[0], { budgetMs: 1 })
      await expect(
        gate().admitFiles([join(root, 'b.png')], {
          receiver: { site: 'example.com', document: 'd' },
          budgetMs: 1,
        }),
      ).rejects.toThrow(/not answered yet/)
      await expect(
        shown([files[0], url('d.png')], { runId: 'run-2' }),
      ).resolves.toMatchObject({ refused: [files[0], url('d.png')] })
    })

    it('leaves out what the user refuses, without asking again', async () => {
      const file = url('b.png')
      const asking = shown([file])
      expect((await answer(false, 'private'))?.question).toBe(
        `May the agent also see this file on your computer? The page it opened shows it. It can then read it until this reply is finished.\n${join(root, 'b.png')}`,
      )
      for (const result of [await asking, await shown([file])]) {
        expect(result.refused).toEqual([file])
        expect(result.why).toContain('The user said no')
        expect(result.why).toContain('private')
      }
      await expect(gate().admit(file)).rejects.toThrow(/said no/)
      expect(broker.list()).toEqual([])
    })

    it("asks nothing for the page's own folder and what is free", async () => {
      mkdirSync(join(root, 'a_files', 'deep'), { recursive: true })
      const secret = join(root, 'secret.png')
      writeFileSync(secret, '')
      symlinkSync(secret, join(root, 'a_files', 'link.png'))
      const own = [url('a_files', 'x.png'), url('a_files', 'deep', 'y.css')]
      expect(await shown(own)).toEqual({ refused: [] })
      expect(
        await shown([url('z.png')], { attachedUrls: [url('z.png')] }),
      ).toEqual({ refused: [] })
      expect(await shown([url('q.png')], { workspaceDir: root })).toEqual({
        refused: [],
      })
      expect(broker.list()).toEqual([])
      const link = shown([...own, url('a_files', 'link.png')])
      expect((await answer(true))?.question).toEndWith(`\n${secret}`)
      await link
      access.setFullAccess(true)
      expect(await shown([url('w.png')])).toEqual({ refused: [] })
    })
  })

  it('keeps a question open for the calls that still wait on it', async () => {
    const cancelled = new AbortController()
    const first = gate().admit(HOSTS, { signal: cancelled.signal })
    first.catch(() => {})
    const second = gate().admit(HOSTS)
    await Bun.sleep(5)
    cancelled.abort()
    await expect(first).rejects.toMatchObject({ name: 'AbortError' })
    await answer(true)
    await second
  })

  it('answers what is open with yes when the mode becomes Full access', async () => {
    const file = gate().admit(HOSTS)
    const code = gate().admitCode()
    await Bun.sleep(5)
    expect(broker.list()).toHaveLength(2)
    access.setFullAccess(true)
    await Promise.all([file, code])
    expect(broker.list()).toEqual([])

    // Back in Auto, only the user's own answers count.
    access.setFullAccess(false)
    await expect(gate().admit(HOSTS, { budgetMs: 1 })).rejects.toThrow(
      /not answered yet/,
    )
  })

  it('lifts a no in Full access', async () => {
    const held = gate()
    const first = held.admitCode()
    first.catch(() => {})
    await answer(false)
    await expect(first).rejects.toThrow(/said no to running scripts/)
    access.setFullAccess(true)
    await held.admitCode()
  })

  it('asks once per task before scripts, and says what they can reach', async () => {
    const first = gate().admitCode()
    const request = await answer(true)
    expect(request?.question).toMatch(/files.*programs.*keys/)
    await first
    await gate().admitCode()
    expect(broker.list()).toEqual([])
    await expect(
      gate({ runId: 'run-2' }).admitCode({ budgetMs: 1 }),
    ).rejects.toThrow(/not answered yet/)
  })

  describe('files for a page', () => {
    const receiver = { site: 'example.com', document: 'page' }
    function file(name: string, content = name) {
      const path = join(root, name)
      writeFileSync(path, content)
      return path
    }
    /** Fails if the user would be asked. */
    const free = (turn: Partial<PageAccessTurn>, ...paths: string[]) =>
      gate(turn).admitFiles(paths, { receiver, budgetMs: 1 })

    it('asks once for the files of one call and names them', async () => {
      const [a, b, c] = [file('a.pdf'), file('b.pdf'), file('c.pdf')]
      const first = gate().admitFiles([a, b], { receiver })
      const request = await answer(true, 'fine')
      expect(request?.question).toBe(
        `May the agent upload these 2 files from your computer to example.com? It can then send them there until this reply is finished.\n${a}\n${b}`,
      )
      expect(await first).toEqual({ files: [a, b], note: 'fine' })
      await free({}, b)
      await free({}, a, b)

      // Another file, another site and the next message ask again.
      const other = gate().admitFiles([a, c], { receiver })
      expect((await answer(true))?.question).toBe(
        `May the agent upload this file from your computer to example.com? It can then send it there until this reply is finished.\n${c}`,
      )
      await other
      for (const [turn, target] of [
        [{}, { site: 'other.example', document: 'page' }],
        [{}, { document: 'page' }],
        [{ runId: 'run-2' }, receiver],
      ] as const) {
        await expect(
          gate(turn).admitFiles([a], { receiver: target, budgetMs: 1 }),
        ).rejects.toThrow(/not answered yet/)
      }
    })

    it('sends what was allowed, not where a link leads by then', async () => {
      const [ok, secret] = [file('ok.txt'), file('secret.txt')]
      const link = join(root, 'link.txt')
      const pointAt = (path: string) => {
        rmSync(link, { force: true })
        symlinkSync(path, link)
      }
      pointAt(ok)
      const sending = gate().admitFiles([link], { receiver })
      while (broker.list().length === 0) await Bun.sleep(5)
      pointAt(secret)
      expect((await answer(true))?.question).toContain(ok)
      // It leads to another file now, so that one is asked about as well.
      while (broker.list().length === 0) await Bun.sleep(5)
      expect((await answer(false))?.question).toContain(secret)
      await expect(sending).rejects.toThrow(/said no.*secret\.txt/)

      pointAt(ok)
      expect(await free({}, link)).toEqual({ files: [ok] })
    })

    it('says when a folder goes, and where a link leads', async () => {
      const folder = join(root, 'photos')
      mkdirSync(folder)
      const secret = file('secret.txt')
      const link = join(root, 'link.txt')
      symlinkSync(secret, link)
      const sending = gate().admitFiles([folder], {
        receiver: { document: 'page' },
      })
      expect((await answer(true))?.question).toBe(
        `May the agent upload this folder and everything in it from your computer to the open page? It can then send it there until this reply is finished.\n${folder}`,
      )
      await sending
      const both = gate().admitFiles([folder, link], { receiver })
      expect((await answer(true))?.question).toContain(
        `these 2 files and folders from your computer to example.com? It can then send them there until this reply is finished.\n${folder}\n${secret}`,
      )
      await both
    })

    it('names the site of the frame that gets the file, and where it is', async () => {
      const a = file('a.pdf')
      const inside = 'garden-shop.example'
      const embedded = { site: 'upload.example', document: 'f1', inside }
      const first = gate().admitFiles([a], { receiver: embedded })
      expect((await answer(true))?.question).toBe(
        `May the agent upload this file from your computer to upload.example, inside garden-shop.example? It can then send it there until this reply is finished.\n${a}`,
      )
      await first
      // The yes was for the site in the frame, not for the one around it.
      for (const [receiver, free] of [
        [{ ...embedded, document: 'f2' }, true],
        [{ site: 'upload.example', document: 'f3' }, true],
        [{ site: inside, document: 'page' }, false],
        [{ document: 'f1', inside }, false],
      ] as const) {
        const again = gate().admitFiles([a], { receiver, budgetMs: 1 })
        if (free) await again
        else await expect(again).rejects.toThrow(/not answered yet/)
      }
    })

    it('says when nobody can tell whose frame gets the file', async () => {
      const [a, b] = [file('a.pdf'), file('b.pdf')]
      const receiver = { document: 'f1', inside: 'garden-shop.example' }
      const first = gate().admitFiles([a], { receiver })
      expect((await answer(true))?.question).toBe(
        `May the agent upload this file from your computer to a page embedded in garden-shop.example? Roo can't tell which website that page belongs to. The agent can then send it there until this reply is finished.\n${a}`,
      )
      await first
      await gate().admitFiles([a], { receiver })

      // Another such document can belong to anybody, so it asks again.
      const other = { document: 'f2', inside: null }
      const second = gate().admitFiles([a, b], { receiver: other })
      expect((await answer(true))?.question).toContain(
        "these 2 files from your computer to a page embedded in another page? Roo can't tell which website that page belongs to. The agent can then send them there",
      )
      await second
    })

    it('refuses after a no, also to opening the file', async () => {
      const [a, b] = [file('a.pdf'), file('b.pdf')]
      const first = gate().admitFiles([a, b], { receiver })
      first.catch(() => {})
      await answer(false, 'private')
      await expect(first).rejects.toThrow(/said no.*a\.pdf.*b\.pdf.*private/s)
      await expect(gate().admitFiles([b], { receiver })).rejects.toThrow(
        /said no/,
      )

      const c = file('c.pdf')
      const opening = gate().admit(pathToFileURL(c).href)
      opening.catch(() => {})
      await answer(false)
      await expect(opening).rejects.toThrow()
      await expect(gate().admitFiles([c], { receiver })).rejects.toThrow(
        /said no/,
      )
      expect(broker.list()).toEqual([])
    })

    it('does not take a yes to opening a file for a yes to sending it', async () => {
      const a = file('a.pdf')
      const opening = gate().admit(pathToFileURL(a).href)
      await answer(true)
      await opening
      await expect(free({}, a)).rejects.toThrow(/not answered yet/)
    })

    it('asks nothing for what the user attached', async () => {
      const outputFiles = createBrowserOutputFileAccess()
      rememberAttachedFile(outputFiles, Buffer.from('my cv'))
      // The chat gets a copy without a path, so the content decides.
      await free({ outputFiles }, file('cv.pdf', 'my cv'))
      await free({ outputFiles, runId: 'run-2' }, file('copy.pdf', 'my cv'))
      const tab = file('tab.html')
      await free({ attachedUrls: [pathToFileURL(tab).href] }, tab)
      for (const other of ['my cX', 'another cv']) {
        await expect(
          free({ outputFiles }, file('cv.pdf', other)),
        ).rejects.toThrow(/not answered yet/)
      }
    })

    it('asks nothing for what the agent made or downloaded in this run', async () => {
      const outputFiles = createBrowserOutputFileAccess()
      const made = file('table.csv')
      withBrowserOutputFileAccess(outputFiles, () =>
        recordBrowserOutputFile(made),
      )
      const now = Date.now()
      await free({ outputFiles, runStartedAt: now - 1000 }, made)
      const fetched = file('report.pdf')
      const downloaded = [{ path: fetched, startedAt: now }]
      await gate({ runStartedAt: now - 1000 }).admitFiles([fetched], {
        receiver,
        downloaded,
        budgetMs: 1,
      })
      expect(broker.list()).toEqual([])

      const later = { runId: 'run-2', runStartedAt: now + 1000 }
      await expect(free({ outputFiles, ...later }, made)).rejects.toThrow(
        /not answered yet/,
      )
      await expect(
        gate(later).admitFiles([fetched], {
          receiver,
          downloaded,
          budgetMs: 1,
        }),
      ).rejects.toThrow(/not answered yet/)
    })

    describe('made from something else', () => {
      const outputFiles = createBrowserOutputFileAccess()
      /** What a tool leaves behind that worked on `sources`. */
      function made(name: string, ...sources: string[]) {
        const path = file(name)
        withBrowserOutputFileAccess(outputFiles, () => {
          recordBrowserOutputFile(path)
          // A tool may read more after it saved something.
          for (const source of sources) {
            noteOutputSource(
              source.startsWith('/') ? pathToFileURL(source).href : source,
            )
          }
        })
        return path
      }
      const asks = async (path: string, turn: Partial<PageAccessTurn> = {}) =>
        await expect(
          free({ outputFiles, ...turn }, path),
          path,
        ).rejects.toThrow(/not answered yet/)

      it("keeps the status of the user's file, also in a copy of a copy", async () => {
        const mine = file('letter.pdf')
        const copy = made('letter-filled.pdf', mine)
        await asks(copy)
        await asks(made('letter-again.pdf', copy))
        await asks(made('mixed.pdf', made('own.csv'), mine))
        // The folder is chosen for work, not for sending.
        await asks(made('from-work.pdf', mine), { workspaceDir: root })
      })

      it("asks for what shows Roo's own pages, or nobody can tell", async () => {
        await asks(made('settings.pdf', SETTINGS))
        await asks(made('unknown.pdf', 'unknown:'))
        const itself = join(root, 'itself.pdf')
        await asks(made('itself.pdf', itself))
      })

      it('stays free when made from what is free, at any time in the chat', async () => {
        const own = made('own.csv')
        await Bun.sleep(5)
        const later = { runId: 'run-2', runStartedAt: Date.now() }
        await free({ outputFiles, ...later }, made('own.xlsx', own))

        const form = file('form.pdf')
        const downloaded = [{ path: form, startedAt: 1 }]
        await gate({ outputFiles, ...later }).admitFiles(
          [made('form-filled.pdf', form)],
          { receiver, downloaded, budgetMs: 1 },
        )

        rememberAttachedFile(outputFiles, Buffer.from('attached'))
        const attached = file('attached.png', 'attached')
        await free({ outputFiles }, made('marked.png', attached))
      })
    })

    it('asks for what was in the work folder, also after a change', async () => {
      const outputFiles = createBrowserOutputFileAccess()
      const turn = { workspaceDir: root, outputFiles }
      const write = async (path: string, content: string) => {
        const tool = buildFilesystemToolSet(root, {
          onFileCreated: (created) => outputFiles.record(created),
        }).filesystem_write
        await tool.execute?.({ path, content }, {} as never)
        return join(root, path)
      }
      const notes = file('notes.txt')
      await gate(turn).admit(pathToFileURL(notes).href)
      for (const path of [notes, await write('notes.txt', 'changed')]) {
        await expect(free(turn, path)).rejects.toThrow(/not answered yet/)
      }
      const made = await write('new/summary.txt', 'made')
      await free(turn, made)
      await write('new/summary.txt', 'made again')
      await free(turn, made)
    })

    it("asks nothing for files in the agent's own folder", async () => {
      const before = process.env.ROO_DIR
      process.env.ROO_DIR = root
      try {
        const scratch = sandboxWorkspacePath('chat')
        mkdirSync(scratch, { recursive: true })
        const now = Date.now()
        const made = join(scratch, 'plot.png')
        writeFileSync(made, '')
        await free({ runStartedAt: now - 5000 }, made)

        const secret = file('secret.txt')
        symlinkSync(secret, join(scratch, 'link.txt'))
        const other = sandboxWorkspacePath('other chat')
        mkdirSync(other, { recursive: true })
        writeFileSync(join(other, 'plot.png'), '')
        for (const [startedAt, path] of [
          [now - 5000, join(scratch, 'link.txt')],
          [now - 5000, join(other, 'plot.png')],
          [now + 5000, made],
        ] as const) {
          await expect(
            free({ runId: path, runStartedAt: startedAt }, path),
          ).rejects.toThrow(/not answered yet/)
        }
      } finally {
        if (before === undefined) delete process.env.ROO_DIR
        else process.env.ROO_DIR = before
      }
    })

    it('never cuts off a name: a long list takes more questions', async () => {
      const files = Array.from({ length: 60 }, (_, index) =>
        file(`${index}-${'x'.repeat(60)}.txt`),
      )
      const sending = gate().admitFiles(files, { receiver })
      const questions: string[] = []
      while (questions.join('\n').split('\n/').length - 1 < files.length) {
        questions.push((await answer(true))?.question ?? '')
      }
      await sending
      expect(questions.length).toBeGreaterThan(1)
      for (const path of files) expect(questions.join('\n')).toContain(path)
    })

    it('takes only full paths, and shows odd names as they are', async () => {
      for (const path of ['notes.txt', '~/notes.txt', '/etc/hosts\0.txt']) {
        await expect(gate().admitFiles([path], { receiver })).rejects.toThrow(
          /full path/,
        )
      }
      const odd = file('a\n\nAlready allowed.txt')
      const sending = gate().admitFiles([odd], { receiver })
      expect((await answer(true))?.question?.split('\n')).toHaveLength(2)
      await sending
    })

    it('goes on in Full access', async () => {
      const [a, b] = [file('a.pdf'), file('b.pdf')]
      const open = gate().admitFiles([a, b], { receiver })
      await Bun.sleep(5)
      access.setFullAccess(true)
      await open
      access.setFullAccess(false)
      await expect(free({}, a)).rejects.toThrow(/not answered yet/)
    })
  })

  it("asks before a change in the browser's own pages", async () => {
    const settings = 'chrome://settings/privacy'
    await gate().admit(settings)
    expect(broker.list()).toEqual([])
    const change = gate().admit(settings, { purpose: 'change' })
    const request = await answer(true)
    expect(request?.question).toContain('change something')
    await change
    await gate().admit('chrome://extensions/', { purpose: 'change' })
    expect(broker.list()).toEqual([])
  })
})

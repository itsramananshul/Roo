import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { AskUserBroker } from '../../../src/lib/ask-user/ask-user-broker'
import {
  PageAccess,
  type PageAccessTurn,
} from '../../../src/lib/page-access/page-access'

const SETTINGS =
  'chrome-extension://iabchgbhjfnkjmbmhcncfjmjbdiomica/app.html#/settings'
const HOSTS = 'file:///etc/hosts'

let broker: AskUserBroker
let access: PageAccess
let root: string

beforeEach(() => {
  broker = new AskUserBroker()
  access = new PageAccess(broker)
  root = mkdtempSync(join(tmpdir(), 'page-access-'))
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

function gate(turn: Partial<PageAccessTurn> = {}) {
  return access.gate({
    conversationId: 'chat',
    runId: 'run-1',
    attachedUrls: [],
    ...turn,
  })
}

async function answer(approved: boolean, text?: string) {
  await Bun.sleep(5)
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

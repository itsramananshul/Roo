import { describe, expect, it } from 'bun:test'
import { type Cause, TabJournal } from './tab-journal'

const TAB = 'tab'
const FILE = 'https://files.example/setup.sh'
const USER: Cause = { by: 'user' }
const AGENT: Cause = { by: 'agent', agentId: 'a' }
const UNCLEAR: Cause = { by: 'unclear', agentId: 'a' }

/** A tab with a clock of its own; `loader` had opened the page in it. */
function tab(loader: Cause = USER) {
  let now = 1_000_000
  const journal = new TabJournal(TAB, loader, () => now)
  const wait = (ms: number) => {
    now += ms
  }
  const see = (
    kind: 'pointerdown' | 'pointerup' | 'click' | 'keydown',
    more: { x?: number; link?: string; document?: string } = {},
  ) => {
    const { x, link, document = 'd1' } = more
    const point = x === undefined ? undefined : { x, y: 5 }
    journal.inputSeen({ kind, at: now, document, point, link })
  }
  type Where = Parameters<typeof see>[1]
  const userClicks = (where: Where = { x: 500 }) => {
    see('pointerdown', where)
    see('pointerup', where)
    see('click', where)
  }
  const agentClicks = (where: Where = { x: 10 }, reported = where) => {
    const point = { x: where?.x ?? 0, y: 5 }
    for (const kind of ['pointerdown', 'pointerup'] as const) {
      const done = journal.agentInput('a', kind, point)
      now += 2
      see(kind, reported)
      if (kind === 'pointerup') see('click', reported)
      done()
    }
  }
  /** The page asks for `url`, as the browser reports it: in two ways. */
  const request = (
    url = FILE,
    more: { direct?: boolean; save?: boolean; document?: string } = {},
  ) => {
    const { document = 'd1', ...rest } = more
    now += 1
    journal.requested({ via: 'page', url, at: now, document, ...rest })
    if (more.save) return
    journal.requested({ via: 'browser', url, frameId: TAB })
    journal.navigationStarted(url, TAB)
  }
  const download = (url = FILE, frameId = TAB, watched = true) => {
    now += 1
    const at = now
    now += 250
    return journal.causeOfDownload({ url, frameId, at, watched })
  }
  const runScript = (ms = 2) => {
    const done = journal.agentAct('a')
    return () => {
      now += ms
      done()
    }
  }
  return {
    journal,
    wait,
    see,
    userClicks,
    agentClicks,
    request,
    download,
    runScript,
  }
}

describe('TabJournal', () => {
  it('tells his click on a link from the click of an agent', () => {
    for (const link of [undefined, FILE]) {
      const his = tab(AGENT)
      his.agentClicks()
      his.wait(500)
      his.userClicks({ x: 500, link })
      his.request()
      expect(his.download()).toEqual(USER)

      const its = tab()
      its.userClicks()
      its.wait(500)
      its.agentClicks({ x: 10, link })
      its.request()
      expect(its.download()).toEqual(AGENT)
    }
  })

  it('keeps apart two clicks at the same moment', () => {
    const { journal, see, userClicks, wait, request, download } = tab(AGENT)
    const other = 'https://files.example/other.sh'
    const down = journal.agentInput('a', 'pointerdown', { x: 10, y: 5 })
    see('pointerdown', { x: 500 })
    see('pointerdown', { x: 10 })
    down()
    const up = journal.agentInput('a', 'pointerup', { x: 10, y: 5 })
    see('pointerup', { x: 10 })
    see('click', { x: 10, link: FILE })
    request(FILE, { direct: true })
    see('pointerup', { x: 500 })
    see('click', { x: 500, link: other })
    request(other, { direct: true })
    up()
    expect(download(other)).toEqual(USER)
    expect(download(FILE)).toEqual(AGENT)
    wait(20_000)
    userClicks()
    request()
    expect(download()).toEqual(USER)
  })

  it('believes in his click only when no agent sent one', () => {
    // In a frame there is no place to go by, so the numbers have to match.
    const { journal, agentClicks, request, download, see } = tab(AGENT)
    agentClicks({ x: 10 }, { document: 'frame' })
    request(FILE, { document: 'frame' })
    expect(download()).toEqual(AGENT)

    const done = journal.agentInput('a', 'pointerdown', { x: 10, y: 5 })
    see('pointerdown', { document: 'frame' })
    see('pointerdown', { document: 'frame' })
    request(FILE, { document: 'frame' })
    done()
    expect(download()).toEqual(UNCLEAR)
  })

  it('knows a click that no pointer or key came before as his', () => {
    const { see, request, download } = tab(AGENT)
    see('click', { link: FILE })
    request()
    expect(download()).toEqual(USER)
  })

  it('takes what a script of the agent asks for as the agent’s', () => {
    const { runScript, request, download, wait, userClicks } = tab()
    runScript()()
    request(FILE, { save: true })
    expect(download()).toEqual(AGENT)

    // Later, by a timer, but he has clicked in the page meanwhile.
    runScript()()
    wait(3_000)
    userClicks()
    wait(2_000)
    request()
    expect(download()).toEqual(UNCLEAR)
  })

  it('gives his button its file while a long script of the agent runs', () => {
    const { runScript, request, download, wait, userClicks } = tab()
    const done = runScript()
    wait(5_000)
    userClicks()
    request(FILE, { save: true })
    expect(download()).toEqual(USER)
    done()
  })

  it('goes by who was at work lately when the page took its time', () => {
    const its = tab()
    its.agentClicks()
    its.wait(8_000)
    its.request()
    expect(its.download()).toEqual(AGENT)

    const his = tab(AGENT)
    his.wait(70_000)
    his.userClicks()
    his.wait(4_000)
    his.request()
    expect(his.download()).toEqual(USER)

    const both = tab(AGENT)
    both.agentClicks()
    both.wait(4_000)
    both.userClicks()
    both.wait(4_000)
    both.request()
    expect(both.download()).toEqual(UNCLEAR)
  })

  it('follows a page to the next one, and who sent the tab there', () => {
    const later = 'https://files.example/later'
    const its = tab()
    its.userClicks()
    its.wait(200)
    its.agentClicks({ x: 10, link: later })
    its.request(later)
    its.wait(20)
    its.journal.committed(TAB)
    its.wait(5_000)
    its.request(FILE, { document: 'd2' })
    expect(its.download()).toEqual(AGENT)

    const his = tab(AGENT)
    his.agentClicks()
    his.wait(200)
    his.userClicks({ x: 500, link: later })
    his.request(later)
    his.wait(20)
    his.journal.committed(TAB)
    his.wait(5_000)
    his.request(FILE, { document: 'd2' })
    expect(his.download()).toEqual(USER)
  })

  it('knows what he types into the address bar', () => {
    const { journal, agentClicks, download, wait, request } = tab(AGENT)
    agentClicks()
    wait(10)
    journal.navigationStarted(FILE, TAB)
    expect(download()).toEqual(USER)

    journal.navigationStarted('https://files.example/later', TAB)
    wait(20)
    journal.committed(TAB)
    wait(2_000)
    request(FILE, { document: 'd2' })
    expect(download()).toEqual(USER)
  })

  it('knows where an agent has sent the tab itself', () => {
    const { journal, userClicks, download, wait } = tab()
    userClicks()
    wait(10)
    journal.agentNavigates('a', TAB, FILE)
    wait(5)
    journal.navigationStarted(FILE, TAB)
    expect(download()).toEqual(AGENT)

    // A redirect: the browser reports another address than was asked for.
    journal.agentNavigates('a', TAB, 'https://files.example/get')
    journal.navigationStarted('https://files.example/get', TAB)
    expect(download('https://cdn.example/x.sh')).toEqual(AGENT)
  })

  it('finds who began a redirected download', () => {
    for (const save of [false, true]) {
      const { userClicks, request, download } = tab(AGENT)
      userClicks({ x: 500 })
      request('https://files.example/get', { save })
      expect(download('https://cdn.example/x.sh')).toEqual(USER)
    }
  })

  it('says it is not clear when it has not seen everything', () => {
    const { journal, download, wait, request } = tab(AGENT)
    const regained = journal.loseSight()
    wait(1_000)
    expect(download()).toEqual(UNCLEAR)
    regained()
    wait(70_000)
    expect(download()).toEqual(UNCLEAR)
    journal.agentAct('a')()
    wait(5_000)
    request()
    expect(download()).toEqual(AGENT)

    const used = tab()
    used.journal.usedBefore()
    used.runScript()()
    used.wait(3_000)
    expect(used.download()).toEqual(UNCLEAR)

    const frame = tab(AGENT)
    expect(frame.download(FILE, 'nested', false)).toEqual(UNCLEAR)
  })

  it('is never sure of the agent where he has clicked in the last minutes', () => {
    const { journal, userClicks, runScript, wait, request, download } = tab()
    userClicks()
    wait(5 * 60_000)
    runScript()()
    wait(1_000)
    request()
    expect(download()).toEqual(UNCLEAR)
    wait(6 * 60_000)
    journal.agentAct('a')()
    wait(1_000)
    request()
    expect(download()).toEqual(AGENT)
  })

  it('leaves him his menu, which no page knows about', () => {
    const { userClicks, download, wait } = tab(AGENT)
    wait(90_000)
    userClicks()
    wait(6_000)
    expect(download()).toEqual(USER)
  })

  it('still knows after a long time who was at work', () => {
    const { userClicks, agentClicks, wait, request, download } = tab(AGENT)
    userClicks()
    for (let i = 0; i < 400; i++) {
      agentClicks()
      wait(1_000)
    }
    wait(70_000)
    request()
    expect(download()).toEqual(UNCLEAR)
  })
})

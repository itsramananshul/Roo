import { describe, expect, it } from 'bun:test'
import { type Cause, TabJournal } from './tab-journal'

const TAB = 'tab'
const FILE = 'https://files.example/setup.sh'
const USER: Cause = { by: 'user' }
const AGENT: Cause = { by: 'agent', agentId: 'a' }
const UNCLEAR: Cause = { by: 'unclear', agentId: 'a' }
/** Not certain, as he had a part in the page, but the agent did it. */
const DIRECT: Cause = { ...UNCLEAR, agentDid: 'direct' }
const LIKELY: Cause = { ...UNCLEAR, agentDid: 'likely' }

/** A tab with a clock of its own; `loader` had opened the page in it. */
function tab(cause: Cause = USER) {
  let now = 1_000_000
  const journal = new TabJournal(TAB, { cause }, () => now)
  const wait = (ms: number) => {
    now += ms
  }
  const see = (
    kind: 'pointerdown' | 'pointerup' | 'click' | 'keydown',
    more: {
      x?: number
      link?: string
      document?: string
      onControl?: boolean
    } = {},
  ) => {
    const { x, link, document = 'd1', onControl = kind === 'click' } = more
    const point = x === undefined ? undefined : { x, y: 5 }
    journal.inputSeen({ kind, at: now, document, point, link, onControl })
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
    return journal.causeOfDownload({ url, frameId, at, watched }).cause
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
    time: () => now,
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

      const its = tab(AGENT)
      its.agentClicks({ x: 10, link })
      its.request()
      expect(its.download()).toEqual(AGENT)

      const inHisPage = tab()
      inHisPage.userClicks()
      inHisPage.wait(500)
      inHisPage.agentClicks({ x: 10, link })
      inHisPage.request()
      expect(inHisPage.download()).toEqual(link ? DIRECT : LIKELY)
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
    expect(download(FILE)).toEqual(DIRECT)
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
    expect(download()).toMatchObject(UNCLEAR)
  })

  it('knows a click that no pointer or key came before as his', () => {
    const { see, request, download } = tab(AGENT)
    see('click', { link: FILE })
    request()
    expect(download()).toEqual(USER)
  })

  it('takes what a script of the agent asks for as the agent’s', () => {
    const { runScript, request, download, wait, userClicks } = tab(AGENT)
    runScript()()
    request(FILE, { save: true })
    expect(download()).toEqual(AGENT)

    // Later, by a timer, but he has clicked in the page meanwhile.
    runScript()()
    wait(3_000)
    userClicks()
    wait(6_000)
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

  it('never lets time turn his page into the agent’s', () => {
    for (const wait of [1_000, 14_000, 95_000, 5 * 60_000, 40 * 60_000]) {
      // He has opened the page, and the agent pressed something in it.
      const opened = tab()
      opened.wait(wait)
      opened.agentClicks()
      opened.wait(9_000)
      opened.request()
      expect(opened.download()).toEqual(LIKELY)

      // He has pressed "Build my file" in a page of the agent.
      const pressed = tab(AGENT)
      pressed.userClicks()
      pressed.wait(wait)
      pressed.agentClicks()
      pressed.wait(wait)
      pressed.request()
      expect(pressed.download()).toMatchObject(UNCLEAR)
    }
  })

  it('knows a slow file of the agent although he has clicked since', () => {
    const { agentClicks, wait, userClicks, request, download } = tab()
    agentClicks()
    wait(66_000)
    userClicks()
    wait(6_000)
    request()
    expect(download()).toEqual(UNCLEAR)
  })

  it('goes by his click when the page answers it soon', () => {
    for (const loader of [USER, AGENT]) {
      for (const wait of [800, 1_500, 4_000]) {
        const t = tab(loader)
        t.agentClicks()
        t.wait(1_300)
        t.userClicks()
        t.wait(wait)
        t.request(FILE, { save: true })
        const at = 1_000_000 + 1_304 + wait
        const { cause, onlyFor } = t.journal.causeOfDownload({
          url: FILE,
          frameId: TAB,
          at: at + 2,
        })
        expect(cause).toEqual(USER)
        // Whoever asks has to look whether that click did anything.
        expect(onlyFor?.kind).toBe('click')

        const between = tab(loader)
        between.agentClicks()
        between.wait(1_300)
        between.userClicks()
        between.wait(wait / 2)
        between.agentClicks()
        between.wait(wait / 2)
        between.request(FILE, { save: true })
        expect(between.download()).toMatchObject(UNCLEAR)
      }
    }
  })

  it('takes a click on nothing for no reason of a download', () => {
    const { journal, agentClicks, wait, see, request, download } = tab(AGENT)
    agentClicks()
    wait(70_000)
    see('pointerdown', { x: 500 })
    see('pointerup', { x: 500 })
    journal.inputSeen({ kind: 'click', at: 1_070_004, document: 'd1' })
    wait(1_000)
    request()
    expect(download()).toEqual(UNCLEAR)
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

    // A thank-you page he opens: it may start its download at once.
    for (const wait of [0, 5_000]) {
      const his = tab(AGENT)
      his.agentClicks()
      his.wait(200)
      his.userClicks({ x: 500, link: later })
      his.request(later)
      his.wait(20)
      his.journal.committed(TAB)
      his.wait(wait)
      his.request(FILE, { document: 'd2' })
      expect(his.download()).toEqual(USER)
    }
  })

  it('keeps his part in a page the tab goes back to', () => {
    const later = 'https://files.example/later'
    const { journal, userClicks, download, wait, request } = tab(AGENT)
    userClicks()
    wait(1_000)
    journal.agentNavigates('a', TAB, later)
    journal.navigationStarted(later, TAB)
    journal.committed(TAB)
    wait(11 * 60_000)
    request()
    expect(download()).toEqual(AGENT)
    journal.agentNavigates('a', TAB, undefined, 'history')
    journal.navigationStarted('https://files.example/', TAB, 'history')
    journal.committed(TAB)
    wait(1_000)
    request()
    expect(download()).toEqual(LIKELY)
  })

  it('remembers a script that the agent leaves for later pages', () => {
    const { journal, download, wait } = tab()
    journal.agentStays('a')
    wait(10)
    journal.navigationStarted('https://files.example/', TAB, 'reload')
    journal.committed(TAB)
    wait(1_000)
    expect(download()).toEqual(UNCLEAR)
  })

  it('does not take his reload for the one of an agent', () => {
    const { journal, download, wait } = tab(AGENT)
    const page = 'https://files.example/'
    journal.agentNavigates('a', TAB, undefined, 'reload')
    journal.navigationStarted(page, TAB, 'reload')
    journal.committed(TAB)
    wait(1_000)
    journal.navigationStarted(page, TAB, 'reload')
    journal.committed(TAB)
    wait(1_000)
    expect(download()).toEqual(USER)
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
    const { journal, userClicks, download, wait } = tab(AGENT)
    journal.agentNavigates('a', TAB, FILE)
    wait(5)
    journal.navigationStarted(FILE, TAB)
    expect(download()).toEqual(AGENT)

    // A redirect: the browser reports another address than was asked for.
    journal.agentNavigates('a', TAB, 'https://files.example/get')
    journal.navigationStarted('https://files.example/get', TAB)
    expect(download('https://cdn.example/x.sh')).toEqual(AGENT)

    // The browser prefers the secure address, for a page as for a file.
    journal.agentNavigates('a', TAB, 'http://files.example/setup.sh')
    journal.navigationStarted(FILE, TAB)
    expect(download()).toEqual(AGENT)

    userClicks()
    wait(10)
    journal.agentNavigates('a', TAB, FILE)
    journal.navigationStarted(FILE, TAB)
    expect(download()).toEqual(DIRECT)
  })

  it('knows what he loads again in a tab an agent has opened', () => {
    const page = 'https://pages.example/'
    /** Its start is often missed: the tab is watched only after that. */
    const opened = (url: string) => {
      let now = 1_000_000
      const opening = { cause: AGENT, url }
      const journal = new TabJournal(TAB, opening, () => now)
      const load = (
        after: number,
        kind?: 'reload',
        what: 'a page' | 'a file' = 'a page',
      ) => {
        now += after
        journal.navigationStarted(url, TAB, kind)
        if (what === 'a page') journal.committed(TAB)
      }
      const download = () => {
        now += 5_000
        const at = now
        now += 250
        return journal.causeOfDownload({ url: FILE, frameId: TAB, at }).cause
      }
      return { load, download }
    }

    const reloaded = opened(page)
    reloaded.load(20_000, 'reload')
    expect(reloaded.download()).toEqual(USER)

    // Entered again, or the start the agent asked for, only very late.
    const entered = opened(page)
    entered.load(20_000)
    expect(entered.download()).toEqual(UNCLEAR)

    const seen = opened(page)
    seen.load(100)
    expect(seen.download()).toEqual(AGENT)

    const file = opened(FILE)
    expect(file.download()).toEqual(AGENT)
    file.load(500, undefined, 'a file')
    expect(file.download()).toEqual(USER)
  })

  it('does not let a file that never came claim his next one', () => {
    const dead = 'https://files.example/never'
    const { journal, agentClicks, request, see, download, wait } = tab(AGENT)
    agentClicks({ x: 10, link: dead })
    request(dead, { save: true })
    wait(5_000)
    // The address bar, and then "Save link as", which no page knows about.
    journal.navigationStarted(FILE, TAB)
    expect(download()).toEqual(USER)
    see('pointerdown', { x: 500 })
    journal.inputSeen({
      kind: 'contextmenu',
      at: 1_006_000,
      document: 'd1',
      link: FILE,
    })
    wait(20_000)
    expect(download()).toEqual(USER)
    // The agent's own, when it comes after all from another address.
    expect(download('https://cdn.example/x.sh')).toEqual(DIRECT)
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
    expect(download()).toEqual(LIKELY)
    // Nobody has ever clicked or typed there, so nothing was missed.
    journal.reportsBegin(false)
    expect(download()).toEqual(AGENT)
    journal.reportsBegin(true)
    expect(download()).toEqual(LIKELY)

    const frame = tab(AGENT)
    expect(frame.download(FILE, 'nested', false)).toEqual(UNCLEAR)
  })

  it('knows his next page once the reports have ended', () => {
    const next = 'https://files.example/next'
    for (const direct of [true, false]) {
      const { journal, agentClicks, wait, download } = tab(AGENT)
      agentClicks()
      wait(60_000)
      journal.loseSight(true)
      wait(60_000)
      expect(download()).toMatchObject(UNCLEAR)
      journal.requested({ via: 'browser', url: next, frameId: TAB, direct })
      journal.navigationStarted(next, TAB)
      wait(20)
      journal.committed(TAB)
      wait(1_000)
      // A script of the agent's page may have done it, a link only he.
      expect(download()).toEqual(direct ? USER : UNCLEAR)
    }
  })

  it('leaves him his menu, which no page knows about', () => {
    const { userClicks, download, wait } = tab(AGENT)
    wait(90_000)
    userClicks()
    wait(3_000)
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
    wait(60 * 60_000)
    agentClicks()
    expect(download()).toEqual(LIKELY)
  })
})

/** The same numbers for the same seed, so that a failure can be repeated. */
function dice(seed: number) {
  let state = seed
  const next = () => {
    state = (state + 0x6d2b79f5) | 0
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state)
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 2 ** 32
  }
  return <T>(choices: readonly T[]): T =>
    choices[Math.floor(next() * choices.length)]
}

describe('whatever both do in a tab, and whenever', () => {
  const SOON = 5_000
  const ACTIONS = [
    'his click',
    'his click on nothing',
    'his key',
    'agent click',
    'agent script',
    'his address',
    'his link',
    'his way back',
    'agent address',
    'agent link',
    'wait',
    'wait',
    'file',
    'file',
    'file',
  ] as const

  /**
   * One made-up story of a tab. The judge keeps nothing but the rule: who has
   * opened the page, who has done something in it, and who came last.
   */
  function play(seed: number) {
    const roll = dice(seed)
    const byAgent = roll([true, false])
    const t = tab(byAgent ? AGENT : USER)
    const story: string[] = [byAgent ? 'agent opens' : 'he opens']
    let page = { his: !byAgent, agent: byAgent }
    let everAgent = byAgent
    /** His last click since the agent did something, and when. */
    let click: number | undefined
    let count = 0
    const show = (by: 'his' | 'agent', url: string) => {
      t.journal.navigationStarted(url, TAB)
      t.journal.committed(TAB)
      t.journal.reportsBegin(false)
      page = { his: by === 'his', agent: by === 'agent' }
      everAgent ||= page.agent
      click = undefined
    }
    const agentDid = () => {
      page.agent = true
      everAgent = true
      click = undefined
    }
    const seen = { agent: 0, unclear: 0, user: 0 }
    for (let step = 0; step < 14; step++) {
      const action = roll(ACTIONS)
      const url = `https://pages.example/${count++}`
      const file = `https://files.example/${count}.sh`
      story.push(action)
      // Longer than what counts as the same moment.
      t.wait(200)
      switch (action) {
        case 'his click':
          t.userClicks({ x: 500 })
          page.his = true
          click = t.time()
          break
        case 'his click on nothing':
          t.userClicks({ x: 500, onControl: false })
          page.his = true
          break
        case 'his key':
          t.see('keydown')
          page.his = true
          break
        case 'agent click':
          t.agentClicks()
          agentDid()
          break
        case 'agent script':
          t.runScript(roll([2, 400, 8_000]))()
          agentDid()
          break
        case 'his address':
          show('his', url)
          break
        case 'his link':
          t.userClicks({ x: 500, link: url })
          t.journal.requested({ via: 'browser', url, frameId: TAB })
          show('his', url)
          break
        case 'his way back':
          t.journal.navigationStarted(url, TAB, 'history')
          t.journal.committed(TAB)
          t.journal.reportsBegin(false)
          // Which of the earlier pages that is, nobody can tell.
          page = { his: true, agent: everAgent }
          click = undefined
          break
        case 'agent address':
          t.journal.agentNavigates('a', TAB, url)
          show('agent', url)
          break
        case 'agent link':
          t.agentClicks({ x: 10, link: url })
          t.journal.requested({ via: 'browser', url, frameId: TAB })
          show('agent', url)
          break
        case 'wait':
          t.wait(roll([500, 1_500, 9_000, 14_000, 72_000, 95_000, 40 * 60_000]))
          break
        case 'file': {
          const delay = roll([0, 800, 1_500, 9_000, 72_000, 40 * 60_000])
          t.wait(delay)
          story.push(`after ${delay} ms`)
          t.request(file, { save: roll([true, false]) })
          const isHisClick = click !== undefined && t.time() - click <= SOON
          const cause = t.download(file)
          story.push(`-> ${cause.by}`)
          const right = !page.agent
            ? 'user'
            : !page.his
              ? 'agent'
              : isHisClick
                ? 'user'
                : 'unclear'
          const what = `seed ${seed}: ${story.join(', ')}`
          expect(`${cause.by} in ${what}`).toBe(`${right} in ${what}`)
          seen[cause.by]++
          break
        }
      }
    }
    return { story, seen }
  }

  it('deletes nothing he had a part in, and asks only in doubt', () => {
    const total = { agent: 0, unclear: 0, user: 0 }
    for (let seed = 1; seed <= 4_000; seed++) {
      const { seen } = play(seed)
      for (const by of ['agent', 'unclear', 'user'] as const) {
        total[by] += seen[by]
      }
    }
    // Each of the three has really come up.
    expect(Math.min(...Object.values(total))).toBeGreaterThan(500)
  })
})

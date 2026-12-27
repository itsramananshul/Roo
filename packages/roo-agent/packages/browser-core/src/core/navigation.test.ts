import { describe, expect, it } from 'bun:test'
import type { ProtocolApi } from '@roo/cdp-protocol/protocol-api'
import { Navigation, waitForLoad } from './navigation'
import type { PageManager } from './pages'

/** Page whose readyState reads come from `states` (the last one repeats). */
function pageSession(states: Array<string | Error | 'hang'>) {
  let reads = 0
  return {
    session: {
      Runtime: {
        evaluate: async () => {
          const next = states[Math.min(reads++, states.length - 1)]
          if (next === 'hang') return new Promise(() => {})
          if (next instanceof Error) throw next
          return {
            result: { value: { readyState: next, url: 'https://slow.test/' } },
          }
        },
      },
    } as unknown as ProtocolApi,
    reads: () => reads,
  }
}

describe('waitForLoad', () => {
  it('returns control with the load state instead of giving up silently', async () => {
    const page = pageSession(['loading', 'interactive'])
    const state = await waitForLoad(page.session, { returnAfterMs: 400 })
    expect(state).toEqual({
      complete: false,
      readyState: 'interactive',
      url: 'https://slow.test/',
    })
  })

  it('with only a signal, keeps waiting until the page completes', async () => {
    const page = pageSession(['loading', 'loading', 'loading', 'complete'])
    const state = await waitForLoad(page.session, {
      signal: new AbortController().signal,
    })
    expect(state.complete).toBe(true)
    expect(page.reads()).toBe(4)
  })

  it('ends on Stop', async () => {
    const controller = new AbortController()
    const waiting = waitForLoad(pageSession(['loading']).session, {
      signal: controller.signal,
    })
    setTimeout(() => controller.abort(), 100)
    await expect(waiting).rejects.toThrow()
  })

  it('returns at its return point when a readyState read never answers', async () => {
    const page = pageSession(['hang'])
    const started = Date.now()
    const state = await Promise.race([
      waitForLoad(page.session, { returnAfterMs: 120 }),
      Bun.sleep(2_000).then(() => 'still waiting'),
    ])
    expect(state).toMatchObject({ complete: false })
    expect(Date.now() - started).toBeLessThan(1_500)
  })

  it('stops at a dialog instead of hanging on a frozen page', async () => {
    let fire = () => {}
    const started = Date.now()
    const waiting = waitForLoad(
      pageSession(['loading', 'hang']).session,
      { signal: new AbortController().signal },
      (listener) => {
        fire = listener
        return () => {}
      },
    )
    setTimeout(() => fire(), 300)
    const state = await waiting
    expect(state).toMatchObject({ complete: false, dialog: true })
    expect(Date.now() - started).toBeLessThan(2_000)
  })

  it('keeps polling through a torn-down context but not a closed tab', async () => {
    const reloaded = pageSession([
      new Error('CDP error: Execution context was destroyed.'),
      'complete',
    ])
    expect(
      (await waitForLoad(reloaded.session, { returnAfterMs: 5_000 })).complete,
    ).toBe(true)
    const closed = pageSession([
      new Error('CDP error: Session with given id not found.'),
    ])
    await expect(
      waitForLoad(closed.session, { signal: new AbortController().signal }),
    ).rejects.toThrow('Session with given id not found')
  })
})

/** A Navigation over a fake page whose navigation commands answer per `answer`. */
function navigationFor(options: {
  answer: 'never' | 'now'
  states?: string[]
  /** What Page.navigate answers. */
  result?: { errorText?: string; isDownload?: boolean }
  history?: {
    currentIndex: number
    entries: Array<{ id: number; url: string }>
  }
  pending?: { url: string }
}) {
  const page = pageSession(options.states ?? ['complete'])
  const sent: string[] = []
  const command = (name: string) => async () => {
    sent.push(name)
    if (options.answer === 'never') return new Promise(() => {})
    return options.result ?? {}
  }
  const session = {
    ...page.session,
    Page: {
      navigate: command('navigate'),
      reload: command('reload'),
      navigateToHistoryEntry: command('navigateToHistoryEntry'),
      getNavigationHistory: async () =>
        options.history ?? { currentIndex: 0, entries: [] },
    },
  } as unknown as ProtocolApi
  let fire = () => {}
  const pages = {
    getSession: async () => ({ session }),
  } as unknown as PageManager
  const nav = new Navigation(
    pages,
    1,
    (listener) => {
      fire = listener
      return () => {}
    },
    options.pending ? () => options.pending : undefined,
  )
  return { nav, sent, fireDialog: () => fire() }
}

describe('Navigation: commands the browser does not answer', () => {
  it('returns at the return point while the server has not responded', async () => {
    const { nav } = navigationFor({ answer: 'never' })
    const started = Date.now()
    const state = await nav.goto('https://slow.test/', {
      signal: new AbortController().signal,
      returnAfterMs: 200,
    })
    expect(state).toMatchObject({
      complete: false,
      url: 'https://slow.test/',
      awaitingResponse: true,
    })
    expect(Date.now() - started).toBeLessThan(2_000)
  })

  it('reports a reload waiting on its server, even though the browser answers at once', async () => {
    const { nav } = navigationFor({
      answer: 'now',
      states: ['hang'],
      pending: { url: 'https://slow.test/' },
    })
    const started = Date.now()
    const state = await nav.reload({ returnAfterMs: 150 })
    expect(state).toMatchObject({
      complete: false,
      url: 'https://slow.test/',
      awaitingResponse: true,
    })
    expect(Date.now() - started).toBeLessThan(1_500)
  })

  it('reports a back navigation waiting on its server', async () => {
    const { nav } = navigationFor({
      answer: 'now',
      states: ['hang'],
      pending: { url: 'https://a.test/' },
      history: {
        currentIndex: 1,
        entries: [
          { id: 10, url: 'https://a.test/' },
          { id: 11, url: 'https://b.test/' },
        ],
      },
    })
    const state = await nav.back({ returnAfterMs: 150 })
    expect(state).toMatchObject({
      complete: false,
      url: 'https://a.test/',
      awaitingResponse: true,
    })
  })

  it('does not call a frozen page awaiting the server when nothing is pending', async () => {
    const { nav } = navigationFor({
      answer: 'now',
      states: ['hang'],
    })
    const state = await nav.reload({ returnAfterMs: 150 })
    expect(state).toMatchObject({ complete: false })
    expect(state.awaitingResponse).toBeUndefined()
  })

  it('reports a failed load as failed even when a navigation is pending', async () => {
    const { nav } = navigationFor({
      answer: 'now',
      result: { errorText: 'net::ERR_NAME_NOT_RESOLVED' },
      states: ['hang'],
      pending: { url: 'https://slow.test/' },
    })
    const state = await nav.goto('https://down.test/', { returnAfterMs: 150 })
    expect(state).toMatchObject({ failed: 'net::ERR_NAME_NOT_RESOLVED' })
    expect(state.awaitingResponse).toBeUndefined()
  })

  it('returns when a leave-page dialog holds the navigation', async () => {
    const { nav, fireDialog } = navigationFor({ answer: 'never' })
    const waiting = nav.goto('https://next.test/', {
      signal: new AbortController().signal,
    })
    setTimeout(fireDialog, 100)
    const outcome = await Promise.race([
      waiting,
      Bun.sleep(2_000).then(() => 'still waiting'),
    ])
    expect(outcome).toMatchObject({ complete: false, dialog: true })
  })

  it('goes back from the browser side, without running page script', async () => {
    const { nav, sent } = navigationFor({
      answer: 'now',
      history: {
        currentIndex: 1,
        entries: [
          { id: 10, url: 'https://a.test/' },
          { id: 11, url: 'https://b.test/' },
        ],
      },
    })
    const state = await nav.back({ returnAfterMs: 1_000 })
    expect(sent).toEqual(['navigateToHistoryEntry'])
    expect(state.complete).toBe(true)
  })
})

describe('Navigation: commands that go nowhere', () => {
  it('says when there is no page to go back or forward to', async () => {
    const { nav, sent } = navigationFor({
      answer: 'now',
      history: {
        currentIndex: 0,
        entries: [{ id: 1, url: 'https://a.test/' }],
      },
    })
    expect(await nav.forward()).toMatchObject({ noHistory: true })
    expect(await nav.back()).toMatchObject({ noHistory: true })
    expect(sent).toEqual([])
  })

  it('says when the page could not be loaded', async () => {
    const { nav } = navigationFor({
      answer: 'now',
      result: { errorText: 'net::ERR_CONNECTION_REFUSED' },
    })
    expect(await nav.goto('https://down.test/')).toMatchObject({
      failed: 'net::ERR_CONNECTION_REFUSED',
    })
  })

  it('says when the address was a download', async () => {
    const { nav } = navigationFor({
      answer: 'now',
      result: { errorText: 'net::ERR_ABORTED', isDownload: true },
    })
    const state = await nav.goto('https://a.test/report.zip')
    expect(state.download).toBe(true)
    expect(state.failed).toBeUndefined()
  })
})

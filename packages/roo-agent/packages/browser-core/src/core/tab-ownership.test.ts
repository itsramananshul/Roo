import { describe, expect, it } from 'bun:test'
import {
  describeOwner,
  IDLE_CLAIM_EXPIRY_MS,
  LATE_POPUP_MS,
  TabOwnership,
  tabOwnershipOf,
} from './tab-ownership'

const alice = { id: 'conversation:a', label: 'run a' }
const bob = { id: 'conversation:b', label: 'run b' }

describe('TabOwnership', () => {
  it('tells whether another live owner holds a tab', () => {
    let live = true
    const ownership = new TabOwnership()
    ownership.setLivenessProbe(() => live)
    ownership.claim(1, alice)
    expect(ownership.heldByOther(1, bob)).toBe(true)
    expect(ownership.heldByOther(1, alice)).toBe(false)
    // Unclaimed tabs are the user's, not another agent's.
    expect(ownership.heldByOther(2, bob)).toBe(false)
    // A finished run no longer holds its tabs.
    live = false
    expect(ownership.heldByOther(1, bob)).toBe(false)
    live = true
    ownership.mark(1, alice, 'released')
    expect(ownership.heldByOther(1, bob)).toBe(false)
  })

  it('remembers the tab each owner used last', () => {
    let now = 0
    const ownership = new TabOwnership(() => now)
    ownership.claim(1, alice)
    now = 1
    ownership.claim(2, alice)
    now = 2
    ownership.claim(3, bob)
    expect(ownership.lastUsedBy(alice.id)).toBe(2)
    now = 3
    ownership.checkDrive(1, alice)
    expect(ownership.lastUsedBy(alice.id)).toBe(1)
    expect(ownership.lastUsedBy(bob.id)).toBe(3)
    expect(ownership.lastUsedBy('conversation:none')).toBeUndefined()
  })

  it('lets the owner drive and refuses another live agent', () => {
    const ownership = new TabOwnership()
    ownership.claim(1, alice)
    expect(ownership.checkDrive(1, alice)).toEqual({ ok: true, claimed: false })
    const refused = ownership.checkDrive(1, bob)
    expect(refused.ok).toBe(false)
    if (!refused.ok) expect(refused.reason).toBe('other-agent')
  })

  it('refuses the user tab unless it is handed over', () => {
    const ownership = new TabOwnership()
    const refused = ownership.checkDrive(5, alice)
    expect(refused).toEqual({ ok: false, reason: 'user-tab' })
    const granted = ownership.checkDrive(5, { ...alice, grantedTabIds: [5] })
    expect(granted).toEqual({ ok: true, claimed: true })
    expect(ownership.get(5)?.ownerId).toBe(alice.id)
  })

  it('lets the same run go on in a tab it handed off once the user is done', () => {
    let now = 100
    const ownership = new TabOwnership(() => now)
    ownership.setLivenessProbe(() => ({
      startedAt: 50,
      isBusy: () => true,
      isAsking: () => false,
    }))
    ownership.claim(1, alice)
    ownership.mark(1, alice, 'handoff')
    now = 200
    const granted = { ...alice, grantedTabIds: [1] }
    expect(ownership.checkDrive(1, granted).ok).toBe(false)
    expect(ownership.handOver(1, alice)).toBe(true)
    expect(ownership.checkDrive(1, alice)).toEqual({ ok: true, claimed: false })
  })

  it('counts a tab the user sends along again after it was handed back', () => {
    let now = 100
    const ownership = new TabOwnership(() => now)
    ownership.setLivenessProbe(() => ({
      startedAt: 50,
      isBusy: () => true,
      isAsking: () => false,
    }))
    ownership.claim(1, alice)
    ownership.mark(1, alice, 'released')
    now = 200
    ownership.renewGrant(1, alice.id)
    const granted = { ...alice, grantedTabIds: [1] }
    expect(ownership.checkDrive(1, granted).ok).toBe(true)
  })

  it('never hands over a tab another agent is working in', () => {
    const ownership = new TabOwnership()
    ownership.claim(1, bob)
    expect(ownership.handOver(1, alice)).toBe(false)
    expect(ownership.checkDrive(1, bob).ok).toBe(true)
  })

  it('needs no hand-over in Full access, except from another agent', () => {
    const ownership = new TabOwnership()
    const full = { ...alice, fullAccess: true }
    expect(ownership.checkDrive(5, alice).ok).toBe(false)
    expect(ownership.mayClose(5, alice)).toBe(false)
    expect(ownership.mayClose(5, full)).toBe(true)
    expect(ownership.checkDrive(5, full)).toEqual({ ok: true, claimed: true })
    ownership.claim(6, bob)
    expect(ownership.checkDrive(6, full).ok).toBe(false)
    expect(ownership.mayClose(6, full)).toBe(false)
  })

  it('treats a tab claimed only for Full access as the user’s again outside it', () => {
    const ownership = new TabOwnership(() => 1_000)
    const auto = { id: 'conversation:c1', label: 'run' }
    const full = { ...auto, fullAccess: true }
    expect(ownership.checkDrive(7, full)).toEqual({ ok: true, claimed: true })
    expect(ownership.get(7)?.fullAccess).toBe(true)

    expect(ownership.checkDrive(7, auto)).toMatchObject({
      ok: false,
      reason: 'user-tab',
    })
    expect(ownership.view(7, auto).kind).toBe('user')
    expect(ownership.mayClose(7, auto)).toBe(false)
    expect(ownership.openedBy(7, auto)).toBe(false)

    // Switching back to Full works at once.
    expect(ownership.checkDrive(7, full)).toEqual({
      ok: true,
      claimed: false,
    })
    expect(ownership.mayClose(7, full)).toBe(true)
    expect(ownership.view(7, full).kind).toBe('you')

    // A real mode change drops the claim, and Full takes it again.
    ownership.endFullAccess(auto.id)
    expect(ownership.get(7)).toBeUndefined()
    expect(ownership.mayClose(7, auto)).toBe(false)
    expect(ownership.checkDrive(7, full).ok).toBe(true)
  })

  it('applies the normal hand-over rule to a Full-only claim in Auto', () => {
    const ownership = new TabOwnership()
    const auto = { id: 'conversation:c1', label: 'run' }
    const full = { ...auto, fullAccess: true }
    ownership.checkDrive(7, full)
    const granted = { ...auto, grantedTabIds: [7] }
    expect(ownership.checkDrive(7, granted)).toEqual({
      ok: true,
      claimed: true,
    })
    expect(ownership.view(7, auto).kind).toBe('you')
    expect(ownership.mayClose(7, auto)).toBe(true)
  })

  it('keeps opened, handed-over and context tabs after leaving Full access', () => {
    const ownership = new TabOwnership()
    const auto = { id: 'conversation:c1', label: 'run' }
    const full = { ...auto, fullAccess: true }
    ownership.claim(1, auto)
    ownership.checkDrive(2, { ...full, grantedTabIds: [2] })
    ownership.checkDrive(3, { ...full, contextTabId: 3 })

    for (const tabId of [1, 2, 3]) {
      expect(ownership.checkDrive(tabId, auto)).toMatchObject({ ok: true })
      expect(ownership.mayClose(tabId, auto)).toBe(true)
      expect(ownership.view(tabId, auto).kind).toBe('you')
    }
    ownership.endFullAccess(auto.id)
    expect(ownership.ownedBy(auto.id)).toEqual([1, 2, 3])
  })

  it('does not let a hand-over take a tab another live run holds', () => {
    const ownership = new TabOwnership()
    ownership.claim(3, alice)
    const decision = ownership.checkDrive(3, { ...bob, grantedTabIds: [3] })
    expect(decision.ok).toBe(false)
  })

  it('lets the later hand-over win over a client outside Roo', () => {
    let now = 100
    const ownership = new TabOwnership(() => now)
    ownership.setLivenessProbe((id) =>
      id === bob.id
        ? { startedAt: 50, isBusy: () => false, isAsking: () => false }
        : undefined,
    )
    const client = { id: 'mcp:s1', label: 'MCP client' }
    ownership.claim(3, client)
    const before = { ...bob, grantedTabIds: [3], grantedAt: 90 }
    // The client used the tab after the user had sent it along.
    expect(ownership.checkDrive(3, before)).toMatchObject({
      ok: false,
      reason: 'other-agent',
    })
    // Without a hand-over the time says nothing.
    expect(ownership.checkDrive(3, { ...bob, grantedAt: 200 }).ok).toBe(false)

    now = 210
    const after = { ...before, grantedAt: 200 }
    expect(ownership.view(3, after).kind).toBe('user')
    expect(ownership.checkDrive(3, after)).toEqual({ ok: true, claimed: true })
    expect(ownership.checkDrive(3, client)).toMatchObject({
      ok: false,
      reason: 'other-agent',
    })
  })

  it('frees a finished run tab for a new hand-over but not for free', () => {
    const ownership = new TabOwnership()
    ownership.setLivenessProbe((owner) => owner !== alice.id)
    ownership.claim(3, alice)
    expect(ownership.checkDrive(3, bob).ok).toBe(false)
    expect(ownership.checkDrive(3, { ...bob, grantedTabIds: [3] }).ok).toBe(
      true,
    )
    // The finished run still sees its own tab as its own on the next turn.
    ownership.claim(4, alice)
    expect(ownership.checkDrive(4, alice).ok).toBe(true)
  })

  it('tells a tab the caller opened from one the user handed over', () => {
    const ownership = new TabOwnership()
    ownership.claim(1, alice)
    ownership.checkDrive(2, { ...alice, grantedTabIds: [2] })
    expect(ownership.openedBy(1, alice)).toBe(true)
    expect(ownership.openedBy(1, bob)).toBe(false)
    // Also in later turns, which no longer grant it.
    expect(ownership.openedBy(2, alice)).toBe(false)
    // The user started a turn on the agent's own tab.
    expect(ownership.openedBy(1, { ...alice, grantedTabIds: [1] })).toBe(false)
    ownership.mark(1, alice, 'released')
    expect(ownership.openedBy(1, alice)).toBe(false)
  })

  it('lets a caller show only the tabs it works in, without claiming', () => {
    const ownership = new TabOwnership()
    ownership.claim(1, alice)
    ownership.claim(2, bob)
    expect(ownership.checkShow(1, alice)).toEqual({ ok: true })
    expect(ownership.checkShow(2, alice)).toMatchObject({
      ok: false,
      reason: 'other-agent',
    })
    expect(ownership.checkShow(9, alice)).toEqual({
      ok: false,
      reason: 'user-tab',
    })
    expect(ownership.checkShow(9, { ...alice, grantedTabIds: [9] })).toEqual({
      ok: true,
    })
    // A popup of its own tab, and a result it handed off, but not a released tab.
    expect(ownership.checkShow(7, alice, 1)).toEqual({ ok: true })
    ownership.claim(3, alice)
    ownership.mark(3, alice, 'handoff')
    expect(ownership.checkShow(3, alice)).toEqual({ ok: true })
    ownership.claim(4, alice)
    ownership.mark(4, alice, 'released')
    expect(ownership.checkShow(4, alice).ok).toBe(false)
    expect(ownership.get(9)).toBeUndefined()
    expect(ownership.get(7)).toBeUndefined()
  })

  it('release and handoff give the tab back to the user', () => {
    const ownership = new TabOwnership()
    ownership.claim(1, alice)
    expect(ownership.mark(1, bob, 'released')).toBe(false)
    expect(ownership.mark(1, alice, 'handoff')).toBe(true)
    expect(ownership.checkDrive(1, alice).ok).toBe(false)
    const view = ownership.view(1, alice)
    expect(view.kind).toBe('user')
    expect(describeOwner(view)).toBe('user (handed off)')
    expect(ownership.ownedBy(alice.id)).toEqual([])
    // The user can hand it back.
    expect(ownership.checkDrive(1, { ...alice, grantedTabIds: [1] }).ok).toBe(
      true,
    )
  })

  it('does not let the same run reclaim a tab it handed back', () => {
    let now = 100
    let runStartedAt = 50
    const ownership = new TabOwnership(() => now)
    ownership.setLivenessProbe((id) =>
      id === alice.id
        ? {
            startedAt: runStartedAt,
            isBusy: () => false,
            isAsking: () => false,
          }
        : true,
    )
    ownership.claim(1, alice)
    expect(ownership.mark(1, alice, 'handoff')).toBe(true)
    const sameTurn = { ...alice, grantedTabIds: [1] }
    expect(ownership.checkDrive(1, sameTurn)).toMatchObject({
      ok: false,
      reason: 'user-tab',
    })
    // The user starts the next message on the tab: that hand-over is new.
    runStartedAt = 200
    now = 200
    expect(ownership.checkDrive(1, sameTurn)).toEqual({
      ok: true,
      claimed: true,
    })
  })

  it('lets a run use its tab after another run handed it back', () => {
    const ownership = new TabOwnership(() => 100)
    ownership.setLivenessProbe(() => ({
      startedAt: 50,
      isBusy: () => false,
      isAsking: () => false,
    }))
    ownership.claim(1, alice)
    ownership.mark(1, alice, 'released')
    expect(ownership.checkDrive(1, { ...bob, grantedTabIds: [1] })).toEqual({
      ok: true,
      claimed: true,
    })
  })

  it('does not let a run reclaim its handed-back tab after another run used it', () => {
    let now = 100
    let aliceStartedAt = 50
    const ownership = new TabOwnership(() => now)
    ownership.setLivenessProbe((id) => ({
      startedAt: id === alice.id ? aliceStartedAt : 50,
      isBusy: () => false,
      isAsking: () => false,
    }))
    ownership.claim(1, alice)
    expect(ownership.mark(1, alice, 'released')).toBe(true)
    const aliceTurn = { ...alice, grantedTabIds: [1] }
    const bobTurn = { ...bob, grantedTabIds: [1] }
    // Another chat takes the tab the user handed it and hands it back.
    expect(ownership.checkDrive(1, bobTurn)).toEqual({
      ok: true,
      claimed: true,
    })
    now = 120
    expect(ownership.mark(1, bob, 'handoff')).toBe(true)
    expect(ownership.checkDrive(1, bobTurn)).toMatchObject({
      ok: false,
      reason: 'user-tab',
    })
    // Alice's own hand-back in this run still holds after Bob's claim is gone.
    expect(ownership.checkDrive(1, aliceTurn)).toMatchObject({
      ok: false,
      reason: 'user-tab',
    })
    // The user starts a new run of Alice on it: that hand-over is new.
    aliceStartedAt = 200
    now = 200
    expect(ownership.checkDrive(1, aliceTurn)).toEqual({
      ok: true,
      claimed: true,
    })
  })

  it("keeps an adopted handle's hand-back with that client", () => {
    let now = 100
    let startedAt = 50
    const ownership = new TabOwnership(() => now)
    ownership.setLivenessProbe(() => ({
      startedAt,
      isBusy: () => false,
      isAsking: () => false,
    }))
    const first = {
      id: 'mcp:anonymous',
      label: 'MCP client',
      newHandle: 'handle-1',
      grantedTabIds: [1],
    }
    expect(ownership.checkDrive(1, first)).toEqual({ ok: true, claimed: true })
    expect(ownership.mark(1, first, 'released')).toBe(true)
    const adopted = {
      id: 'mcp:handle-1',
      label: 'MCP client',
      grantedTabIds: [1],
    }
    ownership.adopt('handle-1', adopted)
    expect(ownership.checkDrive(1, adopted)).toMatchObject({
      ok: false,
      reason: 'user-tab',
    })
    startedAt = 200
    now = 200
    expect(ownership.checkDrive(1, adopted)).toEqual({
      ok: true,
      claimed: true,
    })
  })

  it('expires idle claims of callers without a liveness probe', () => {
    let now = 0
    const ownership = new TabOwnership(() => now)
    ownership.claim(1, { id: 'mcp:x', label: 'MCP client' })
    expect(ownership.view(1, bob).kind).toBe('agent')
    now = IDLE_CLAIM_EXPIRY_MS + 1
    expect(ownership.view(1, bob).kind).toBe('user')
  })

  describe('a tab left over from an earlier run', () => {
    const later = IDLE_CLAIM_EXPIRY_MS + 1

    /** Alice used tab 1 at 0; her current run started at `startedAt`. */
    function leftover(startedAt: number) {
      const clock = { now: 0 }
      const run = { startedAt, busy: false, asking: false }
      const ownership = new TabOwnership(() => clock.now)
      ownership.setLivenessProbe((id) =>
        id === alice.id
          ? {
              startedAt: run.startedAt,
              isBusy: () => run.busy,
              isAsking: () => run.asking,
            }
          : true,
      )
      ownership.claim(1, alice)
      return { clock, run, ownership }
    }
    const handedToBob = { ...bob, grantedTabIds: [1] }

    it('goes back to the user once it was idle long enough', () => {
      const { clock, ownership } = leftover(1)
      expect(ownership.view(1, bob).kind).toBe('agent')
      clock.now = later
      expect(ownership.view(1, bob).kind).toBe('user')
      // Bob still needs the user's hand-over; Alice may simply go on.
      expect(ownership.checkDrive(1, bob).ok).toBe(false)
      expect(ownership.checkDrive(1, alice).ok).toBe(true)
    })

    it('goes at once to a chat the user sends it along to', () => {
      const { run, ownership } = leftover(1)
      run.busy = true
      expect(ownership.heldByOther(1, bob)).toBe(true)
      run.asking = true
      expect(ownership.heldByOther(1, handedToBob)).toBe(true)
      run.asking = false
      expect(ownership.heldByOther(1, handedToBob)).toBe(false)
      expect(ownership.checkDrive(1, handedToBob).ok).toBe(true)
      // Alice's run does not take it back under Bob's hands.
      expect(ownership.checkDrive(1, alice).ok).toBe(false)
    })

    it('stays with a run that has used it, however long ago', () => {
      const { clock, ownership } = leftover(1)
      clock.now = 2
      ownership.touch(1, bob.id)
      expect(ownership.get(1)?.lastUsedAt).toBe(0)
      ownership.touch(1, alice.id)
      clock.now = 10 * later
      expect(ownership.view(1, bob).kind).toBe('agent')
      expect(ownership.checkDrive(1, handedToBob).ok).toBe(false)
    })

    it('stays with a run that has a call running or a question open', () => {
      const { clock, run, ownership } = leftover(1)
      clock.now = later
      run.busy = true
      expect(ownership.view(1, bob).kind).toBe('agent')
      run.busy = false
      expect(ownership.view(1, bob).kind).toBe('user')
    })
  })

  it('knows when an agent acted in a tab', () => {
    let now = 1_000
    const ownership = new TabOwnership(() => now)
    const acted = (at: number) => ownership.actedAt(1, alice.id, at)
    // A click that first waits a while for its element.
    const done = ownership.startAction(1, alice.id)
    now += 60_000
    expect(acted(now)).toBe(true)
    done()
    const end = now
    // A script much later.
    now += 60_000
    ownership.startAction(1, alice.id)()
    expect([
      acted(999),
      acted(1_000),
      acted(end + LATE_POPUP_MS),
      acted(end + LATE_POPUP_MS + 1),
      acted(now),
    ]).toEqual([false, true, true, false, true])
    expect(ownership.actedAt(1, bob.id, now)).toBe(false)
    expect(ownership.actedAt(2, alice.id, now)).toBe(false)
  })

  it('shares one registry across proxies of a session', () => {
    const protocol = {}
    const session = { protocol }
    const proxy = new Proxy(session, {})
    expect(tabOwnershipOf(session)).toBe(tabOwnershipOf(proxy))
  })

  it('drops a close approval when the tab shows another address', () => {
    const ownership = new TabOwnership()
    ownership.grantClose(
      [{ tabId: 5, url: 'https://shop.test/cart' }],
      alice.id,
    )
    expect(ownership.mayClose(5, alice, 'https://shop.test/cart')).toBe(true)
    expect(ownership.takeCloseGrant(5, alice, 'https://shop.test/letter')).toBe(
      false,
    )
    expect(ownership.takeCloseGrant(5, alice, 'https://shop.test/cart')).toBe(
      false,
    )

    ownership.grantClose(
      [{ tabId: 8, url: 'https://shop.test/cart' }],
      alice.id,
    )
    expect(ownership.mayClose(8, alice, undefined)).toBe(false)
    expect(ownership.takeCloseGrant(8, alice)).toBe(false)
  })

  it('ends a close approval with the run that asked for it', () => {
    let run:
      | { startedAt: number; isBusy: () => boolean; isAsking: () => boolean }
      | undefined = {
      startedAt: 1,
      isBusy: () => false,
      isAsking: () => false,
    }
    const ownership = new TabOwnership()
    ownership.setLivenessProbe((id) =>
      id === alice.id ? (run ? { ...run } : false) : true,
    )
    ownership.grantClose(
      [{ tabId: 5, url: 'https://shop.test/cart' }],
      alice.id,
    )
    expect(ownership.takeCloseGrant(5, alice, 'https://shop.test/cart')).toBe(
      true,
    )

    ownership.grantClose(
      [{ tabId: 6, url: 'https://shop.test/cart' }],
      alice.id,
    )
    run = undefined
    expect(ownership.takeCloseGrant(6, alice, 'https://shop.test/cart')).toBe(
      false,
    )

    run = { startedAt: 2, isBusy: () => false, isAsking: () => false }
    ownership.grantClose(
      [{ tabId: 7, url: 'https://shop.test/cart' }],
      alice.id,
    )
    run = { startedAt: 3, isBusy: () => false, isAsking: () => false }
    expect(ownership.takeCloseGrant(7, alice, 'https://shop.test/cart')).toBe(
      false,
    )
  })

  it('refuses a close approval when no run is live', () => {
    const ownership = new TabOwnership()
    let fail = false
    ownership.setLivenessProbe(() => {
      if (fail) throw new Error('probe failed')
      return false
    })
    ownership.grantClose(
      [{ tabId: 5, url: 'https://shop.test/cart' }],
      alice.id,
    )
    expect(ownership.takeCloseGrant(5, alice, 'https://shop.test/cart')).toBe(
      false,
    )
    fail = true
    ownership.grantClose(
      [{ tabId: 6, url: 'https://shop.test/cart' }],
      alice.id,
    )
    expect(ownership.takeCloseGrant(6, alice, 'https://shop.test/cart')).toBe(
      false,
    )
  })

  it('filters last used tabs without dropping other claims', () => {
    const ownership = new TabOwnership()
    ownership.claim(1, alice)
    ownership.claim(2, alice)
    ownership.claim(3, bob)
    expect(ownership.lastUsedBy(alice.id, (tabId) => tabId !== 2)).toBe(1)
    expect(ownership.lastUsedBy(alice.id, () => false)).toBeUndefined()
    expect(ownership.get(2)).toBeDefined()
    expect(ownership.get(3)).toBeDefined()
  })

  it('forgets closed tabs', () => {
    const ownership = new TabOwnership()
    ownership.claim(1, alice)
    ownership.claim(2, alice)
    ownership.retainOnly([2])
    expect(ownership.get(1)).toBeUndefined()
    expect(ownership.ownedBy(alice.id)).toEqual([2])
  })

  describe('a tab the user handed to a chat', () => {
    /** Runs by owner; a chat without one is not at work. */
    const setup = () => {
      const clock = { now: 100 }
      const runs = new Map<string, number>()
      const ownership = new TabOwnership(() => clock.now)
      ownership.setLivenessProbe((ownerId) => {
        const startedAt = runs.get(ownerId)
        return startedAt === undefined
          ? false
          : { startedAt, isBusy: () => true, isAsking: () => false }
      })
      return { clock, runs, ownership }
    }

    it('stays usable for that chat in later messages', () => {
      const { ownership, runs } = setup()
      ownership.keepHandOver(5, alice.id)
      runs.set(alice.id, 50)
      // The later message came from tab 6.
      const later = { ...alice, grantedTabIds: [6], contextTabId: 6 }
      expect(ownership.checkShow(5, later)).toEqual({ ok: true })
      expect(ownership.mayClose(5, later)).toBe(true)
      expect(describeOwner(ownership.view(5, later))).toBe(
        'user (handed to you)',
      )
      expect(ownership.checkDrive(5, later)).toEqual({
        ok: true,
        claimed: true,
      })
      expect(ownership.get(5)?.handedOver).toBe(true)
      // Only that tab, and only for that chat.
      expect(ownership.checkDrive(7, later).ok).toBe(false)
      runs.clear()
      expect(ownership.checkDrive(5, bob).ok).toBe(false)
      expect(describeOwner(ownership.view(5, bob))).toBe('user')
    })

    it('stays its own after Full access is left', () => {
      const { ownership } = setup()
      ownership.keepHandOver(5, alice.id)
      ownership.checkDrive(5, { ...alice, fullAccess: true })
      ownership.endFullAccess(alice.id)
      expect(ownership.checkDrive(5, alice).ok).toBe(true)
    })

    it('never beats another agent that is working in it', () => {
      const { ownership, runs } = setup()
      ownership.keepHandOver(5, alice.id)
      runs.set(bob.id, 200)
      // Not used in Bob's current run: only a tab sent along now wins there.
      ownership.claim(5, bob)
      const refused = ownership.checkDrive(5, alice)
      expect(!refused.ok && refused.reason).toBe('other-agent')
      expect(ownership.checkShow(5, alice).ok).toBe(false)
      expect(ownership.mayClose(5, alice)).toBe(false)
      runs.clear()
      expect(ownership.checkDrive(5, alice).ok).toBe(true)
    })

    it('goes to the chat the user hands it to next', () => {
      const { ownership } = setup()
      ownership.keepHandOver(5, alice.id)
      ownership.checkDrive(5, alice)
      ownership.keepHandOver(5, bob.id)
      expect(ownership.checkDrive(5, alice).ok).toBe(false)
      expect(ownership.checkDrive(5, bob).ok).toBe(true)

      ownership.keepHandOver(6, alice.id)
      // Done on a step Bob asked for in the tab.
      ownership.handOver(6, bob)
      expect(ownership.checkDrive(6, alice).ok).toBe(false)
    })

    it('leaves a chat the tab it is working in when the user hands it on', () => {
      const { ownership, runs, clock } = setup()
      runs.set(alice.id, 50)
      ownership.keepHandOver(5, alice.id)
      ownership.checkDrive(5, alice)
      clock.now = 200
      runs.set(bob.id, 200)
      ownership.keepHandOver(5, bob.id)
      const sent = { ...bob, grantedTabIds: [5], grantedAt: 200 }
      expect(ownership.checkDrive(5, alice).ok).toBe(true)
      expect(ownership.checkDrive(5, sent).ok).toBe(false)
      runs.delete(alice.id)
      expect(ownership.checkDrive(5, sent).ok).toBe(true)
      expect(ownership.checkDrive(5, alice).ok).toBe(false)
    })

    it('ends when the chat gives it back or it is closed', () => {
      const { ownership } = setup()
      ownership.keepHandOver(5, alice.id)
      ownership.checkDrive(5, alice)
      ownership.mark(5, alice, 'released')
      expect(ownership.checkDrive(5, alice).ok).toBe(false)

      ownership.keepHandOver(6, alice.id)
      ownership.forget(6)
      expect(ownership.checkDrive(6, alice).ok).toBe(false)
      ownership.keepHandOver(7, alice.id)
      ownership.retainOnly([5])
      expect(ownership.checkDrive(7, alice).ok).toBe(false)
    })

    it('stays handed over under a new tab id', () => {
      const { ownership } = setup()
      ownership.keepHandOver(5, alice.id)
      ownership.replaceTab(5, 8)
      expect(ownership.checkDrive(8, alice).ok).toBe(true)
      expect(ownership.checkDrive(5, alice).ok).toBe(false)
    })
  })

  describe('replaceTab', () => {
    it('moves the claim, close grant, hand-back and action spans to the new tab id', () => {
      let now = 100
      const ownership = new TabOwnership(() => now)
      ownership.setLivenessProbe(() => ({
        startedAt: 50,
        isBusy: () => false,
        isAsking: () => false,
      }))
      const granted = { ...alice, grantedTabIds: [10] }
      ownership.checkDrive(10, granted)
      ownership.mark(10, alice, 'handoff')
      ownership.grantClose([{ tabId: 10, url: 'https://shop.test/' }], alice.id)
      ownership.startAction(10, alice.id)
      now = 200
      ownership.replaceTab(10, 11)

      expect(ownership.get(10)).toBeUndefined()
      expect(ownership.get(11)).toMatchObject({
        ownerId: alice.id,
        handedOver: true,
        mark: 'handoff',
      })
      expect(ownership.ownedBy(alice.id)).toEqual([])
      expect(ownership.checkShow(11, alice)).toEqual({ ok: true })
      expect(ownership.takeCloseGrant(11, alice, 'https://shop.test/')).toBe(
        true,
      )
      expect(ownership.actedAt(11, alice.id, 150)).toBe(true)
      expect(ownership.actedAt(10, alice.id, 150)).toBe(false)
      // The hand-back moved too: the same run cannot reclaim it for free.
      expect(
        ownership.checkDrive(11, { ...alice, grantedTabIds: [11] }).ok,
      ).toBe(false)
      // The user sending it along again clears the moved hand-back.
      ownership.renewGrant(11, alice.id)
      expect(
        ownership.checkDrive(11, { ...alice, grantedTabIds: [11] }).ok,
      ).toBe(true)
    })

    it("keeps another chat's approval to close the tab under the new id", () => {
      const ownership = new TabOwnership()
      ownership.setLivenessProbe(() => ({
        startedAt: 50,
        isBusy: () => false,
        isAsking: () => false,
      }))
      ownership.grantClose([10], alice.id)
      ownership.grantClose([11], bob.id)
      ownership.replaceTab(10, 11)
      expect(ownership.takeCloseGrant(11, bob)).toBe(true)
      expect(ownership.takeCloseGrant(11, alice)).toBe(false)
    })

    it('does nothing when the old tab id is unknown', () => {
      const ownership = new TabOwnership()
      ownership.claim(11, bob)
      ownership.replaceTab(10, 11)
      expect(ownership.get(11)?.ownerId).toBe(bob.id)
      expect(ownership.get(10)).toBeUndefined()
    })

    it('does not overwrite a stronger claim on the new tab id with a weaker one', () => {
      const ownership = new TabOwnership()
      ownership.claim(10, alice)
      ownership.mark(10, alice, 'released')
      ownership.claim(11, bob)
      ownership.replaceTab(10, 11)
      expect(ownership.get(11)?.ownerId).toBe(bob.id)
      expect(ownership.get(10)).toBeUndefined()
      // An active claim moves over a released one.
      ownership.claim(12, alice)
      ownership.claim(13, bob)
      ownership.mark(13, bob, 'released')
      ownership.replaceTab(12, 13)
      expect(ownership.get(13)?.ownerId).toBe(alice.id)
      expect(ownership.get(13)?.mark).toBeUndefined()
    })
  })
})

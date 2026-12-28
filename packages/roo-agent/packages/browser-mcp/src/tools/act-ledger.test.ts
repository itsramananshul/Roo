import { describe, expect, it } from 'bun:test'
import type { BrowserSession } from '@roo/browser-core/core/session'
import { act } from './act'
import {
  ACTION_NOT_NOTED_CODE,
  ACTION_NOTES_LOST_CODE,
  REPEAT_COMMIT_CODE,
  runLedgered,
} from './act-commit-guard'
import { type ActionLedger, MemoryActionLedger } from './action-ledger'
import { createFakeBrowser } from './fake-browser.test-support'
import { executeTool, type ToolContext, type ToolResult } from './framework'

const MAIL = 'https://mail.example/compose'

const PAGE = `<html><body>
  <form id="compose">
    <input name="to" value="bob@example.com">
    <textarea name="body">Hello Bob</textarea>
    <input type="hidden" name="csrf" value="token-1">
    <input type="password" name="pin" value="1234">
    <button data-ref="e1"><span data-ref="e9">Send</span></button>
  </form>
  <button data-ref="e2">Add to cart</button>
  <a href="/books" data-ref="e3">Books</a>
  <a href="/signup" data-ref="e7">Sign up</a>
  <a href="#" data-ref="e8">Delete draft</a>
  <div role="button" data-ref="e4" data-at="40,50">Place order</div>
  <form id="search" role="search"><input data-ref="e5" name="q" value="shoes"></form>
  <form id="note"><input data-ref="e6" name="title" value="Groceries"></form>
</body></html>`

function textOf(result: ToolResult): string {
  return result.content
    .map((item) => ('text' in item ? item.text : ''))
    .join('\n')
}

function setup(ledger: MemoryActionLedger | null = new MemoryActionLedger()) {
  const fake = createFakeBrowser({ [MAIL]: PAGE })
  const page = fake.open(MAIL)
  const ctx: ToolContext = {
    session: fake.session,
    ...(ledger && { actionLedger: ledger }),
  }
  const run = (
    args: Record<string, unknown>,
    extra: Partial<ToolContext> = {},
  ) => executeTool(act, { page, diff: 'none', ...args }, { ...ctx, ...extra })
  const clicks = () =>
    fake.inputCalls.filter((call) => call.method !== 'press').length
  const presses = () =>
    fake.inputCalls.filter((call) => call.method === 'press').length
  const doc = () => fake.pages.get(page)?.document as Document
  const focus = (selector: string) => {
    const target = doc().querySelector(selector)
    Object.defineProperty(doc(), 'activeElement', {
      value: target,
      configurable: true,
    })
  }
  return { fake, page, ledger, run, clicks, presses, doc, focus }
}

/** A ledger that cannot save: it only takes notes that may stay in memory. */
function unsavable(): ActionLedger {
  const memory = new MemoryActionLedger()
  const start = memory.start.bind(memory)
  const ledger: ActionLedger = memory
  ledger.start = async (entry, options) => {
    const prior =
      options?.once && (await memory.find(entry.callerId, entry.key))
    if (prior) return prior
    if (!options?.orInMemory) throw new Error('disk gone')
    await start(entry)
    return 'in-memory'
  }
  return ledger
}

describe('act with an action ledger', () => {
  it('never blocks a plain link to another page, even a commit-sounding one', async () => {
    const t = setup()
    await t.run({ kind: 'click', ref: 'e7' })
    const again = await t.run({ kind: 'click', ref: 'e7' })
    expect(again.isError).toBeFalsy()
    expect(t.clicks()).toBe(2)
    expect(t.ledger?.entries() ?? []).toHaveLength(0)
  })

  it('still guards a script link (href "#") that commits something', async () => {
    const t = setup()
    await t.run({ kind: 'click', ref: 'e8' })
    const again = await t.run({ kind: 'click', ref: 'e8' })
    expect(again.isError).toBe(true)
    expect(t.clicks()).toBe(1)
  })

  it('runs and records the first commit click, refuses the identical second', async () => {
    const t = setup()
    const first = await t.run({ kind: 'click', ref: 'e1' })
    expect(first.isError).toBeFalsy()
    expect(t.clicks()).toBe(1)
    const notes = t.ledger?.entries() ?? []
    expect(notes).toHaveLength(1)
    expect(notes[0]).toMatchObject({
      callerId: 'local',
      label: 'Send',
      site: 'https://mail.example',
      kind: 'click',
      status: 'done',
    })
    expect(notes[0]?.key.startsWith('https://mail.example|send|')).toBe(true)

    const second = await t.run({ kind: 'click', ref: 'e1' })
    expect(second.isError).toBe(true)
    const text = textOf(second)
    expect(text).toContain(
      'this looks like a repeat of "Send" on https://mail.example, which this task already started at',
    )
    expect(text).toContain('and completed.')
    expect(text).toContain('Check the real site first')
    expect(text).toContain('call act again with repeat: true')
    expect(text).toContain('ask the user with the ask_user tool')
    expect(second.structuredContent).toMatchObject({
      code: REPEAT_COMMIT_CODE,
      label: 'Send',
      site: 'https://mail.example',
      status: 'completed',
    })
    // Pinned: the structured keys of a refused repeat.
    expect(Object.keys(second.structuredContent as object).sort()).toEqual([
      'code',
      'label',
      'site',
      'startedAt',
      'status',
    ])
    // The refused call dispatched nothing.
    expect(t.clicks()).toBe(1)
  })

  it('treats a click on the label inside the button as the button', async () => {
    const t = setup()
    await t.run({ kind: 'click', ref: 'e1' })
    const viaChild = await t.run({ kind: 'click', ref: 'e9' })
    expect(viaChild.isError).toBe(true)
    expect(t.clicks()).toBe(1)
  })

  it('does not count a click on a button that was still disabled', async () => {
    const t = setup()
    const button = t.doc().querySelector('[data-ref="e1"]') as HTMLButtonElement
    button.disabled = true
    const early = await t.run({ kind: 'click', ref: 'e1' })
    expect(textOf(early)).toContain('This control is disabled')
    expect(t.ledger?.entries()).toHaveLength(0)
    button.disabled = false
    const real = await t.run({ kind: 'click', ref: 'e1' })
    expect(textOf(real)).toBe('ok (click)')
    expect(t.ledger?.entries()[0]?.status).toBe('done')
  })

  it('runs a repeat: true call and records it afresh', async () => {
    const t = setup()
    await t.run({ kind: 'click', ref: 'e1' })
    const before = t.ledger?.entries()[0]?.startedAt ?? 0
    await Bun.sleep(2)
    const again = await t.run({ kind: 'click', ref: 'e1', repeat: true })
    expect(again.isError).toBeFalsy()
    expect(t.clicks()).toBe(2)
    const notes = t.ledger?.entries() ?? []
    expect(notes).toHaveLength(1)
    expect(notes[0]?.startedAt).toBeGreaterThan(before)
    // repeat applies once: the next identical call is refused again.
    expect((await t.run({ kind: 'click', ref: 'e1' })).isError).toBe(true)
    expect(t.clicks()).toBe(2)
  })

  it('runs the same button with different form contents', async () => {
    const t = setup()
    await t.run({ kind: 'click', ref: 'e1' })
    const body = t.doc().querySelector('textarea') as HTMLTextAreaElement
    body.value = 'Hello Alice'
    body.textContent = 'Hello Alice'
    const other = await t.run({ kind: 'click', ref: 'e1' })
    expect(other.isError).toBeFalsy()
    expect(t.clicks()).toBe(2)
    expect(t.ledger?.entries()).toHaveLength(2)
  })

  it('ignores hidden and password inputs in the fingerprint', async () => {
    const t = setup()
    await t.run({ kind: 'click', ref: 'e1' })
    // A new CSRF token after a reload is still the same email.
    t.doc()
      .querySelector('input[name="csrf"]')
      ?.setAttribute('value', 'token-2')
    t.doc().querySelector('input[name="pin"]')?.setAttribute('value', '9999')
    expect((await t.run({ kind: 'click', ref: 'e1' })).isError).toBe(true)
  })

  it('never blocks clicks that do not commit', async () => {
    const t = setup()
    for (let i = 0; i < 2; i++) {
      expect((await t.run({ kind: 'click', ref: 'e2' })).isError).toBeFalsy()
      expect((await t.run({ kind: 'click', ref: 'e3' })).isError).toBeFalsy()
    }
    expect(t.clicks()).toBe(4)
    expect(t.ledger?.entries()).toEqual([])
  })

  it('keys notes by caller', async () => {
    const t = setup()
    await t.run({ kind: 'click', ref: 'e1' })
    const ledger = t.ledger as MemoryActionLedger
    const [mine] = ledger.entries()
    if (!mine) throw new Error('expected a note')
    await ledger.start({
      ...mine,
      callerId: 'conversation:other',
      startedAt: Date.now(),
    })
    expect(
      ledger
        .entries()
        .map((note) => note.callerId)
        .sort(),
    ).toEqual(['conversation:other', 'local'])
    // Another caller's note for the same key does not refuse this caller.
    await ledger.discard('local', mine.key)
    expect((await t.run({ kind: 'click', ref: 'e1' })).isError).toBeFalsy()
  })

  it('refuses a commit that a crash left unconfirmed', async () => {
    const t = setup()
    await t.run({ kind: 'click', ref: 'e1' })
    const ledger = t.ledger as MemoryActionLedger
    const [note] = ledger.entries()
    if (!note) throw new Error('expected a note')
    // As if the process died between "started" and the outcome.
    await ledger.start({ ...note, startedAt: Date.now() })
    const result = await t.run({ kind: 'click', ref: 'e1' })
    expect(result.isError).toBe(true)
    expect(textOf(result)).toContain('and never confirmed.')
    expect(result.structuredContent).toMatchObject({ status: 'unconfirmed' })
  })

  it('tells an unattended run to report the step as blocked', async () => {
    const t = setup()
    await t.run({ kind: 'click', ref: 'e1' })
    const result = await t.run(
      { kind: 'click', ref: 'e1' },
      { attended: false },
    )
    expect(textOf(result)).toContain('report this step as blocked')
    expect(textOf(result)).not.toContain('ask_user')
  })

  it('guards coordinate clicks through the element at that point', async () => {
    const t = setup()
    expect(
      (await t.run({ kind: 'click_at', x: 40, y: 50 })).isError,
    ).toBeFalsy()
    const again = await t.run({ kind: 'click_at', x: 40, y: 50 })
    expect(again.isError).toBe(true)
    expect(textOf(again)).toContain('repeat of "Place order"')
    expect(t.clicks()).toBe(1)
    // A point with no commit control under it is never guarded.
    await t.run({ kind: 'click_at', x: 1, y: 1 })
    await t.run({ kind: 'click_at', x: 1, y: 1 })
    expect(t.clicks()).toBe(3)
  })

  it('guards the button under the pointer on a scrolled page', async () => {
    const t = setup()
    const page = t.fake.pages.get(t.page)
    if (!page) throw new Error('expected a page')
    page.scroll = { x: 0, y: 30 }
    await t.run({ kind: 'click_at', x: 40, y: 20 })
    const again = await t.run({ kind: 'click_at', x: 40, y: 20 })
    expect(again.isError).toBe(true)
    expect(textOf(again)).toContain('repeat of "Place order"')
    // The window's 40,50 is another part of the page now.
    await t.run({ kind: 'click_at', x: 40, y: 50 })
    expect(
      (await t.run({ kind: 'click_at', x: 40, y: 50 })).isError,
    ).toBeFalsy()
  })

  it('guards Enter that submits a form', async () => {
    const t = setup()
    t.focus('input[name="to"]')
    expect((await t.run({ kind: 'press', key: 'Enter' })).isError).toBeFalsy()
    const again = await t.run({ kind: 'press', key: 'Enter' })
    expect(again.isError).toBe(true)
    expect(textOf(again)).toContain('repeat of "Send"')
    expect(t.presses()).toBe(1)
    // Shift+Enter and other keys never are.
    await t.run({ kind: 'press', key: 'Shift+Enter' })
    await t.run({ kind: 'press', key: 'Tab' })
    await t.run({ kind: 'press', key: 'Tab' })
    expect(t.presses()).toBe(4)
  })

  it('labels a form without a submit button "Submit form"', async () => {
    const t = setup()
    t.focus('input[name="title"]')
    await t.run({ kind: 'press', key: 'Enter' })
    const again = await t.run({ kind: 'press', key: 'Enter' })
    expect(textOf(again)).toContain('repeat of "Submit form"')
  })

  it('leaves search forms and plain Enter in a textarea alone', async () => {
    const t = setup()
    t.focus('input[name="q"]')
    await t.run({ kind: 'press', key: 'Enter' })
    await t.run({ kind: 'press', key: 'Enter' })
    t.focus('textarea')
    await t.run({ kind: 'press', key: 'Enter' })
    await t.run({ kind: 'press', key: 'Enter' })
    expect(t.presses()).toBe(4)
    expect(t.ledger?.entries()).toEqual([])
    // Control+Enter in the textarea sends the form.
    await t.run({ kind: 'press', key: 'Control+Enter' })
    expect((await t.run({ kind: 'press', key: 'Control+Enter' })).isError).toBe(
      true,
    )
  })

  it('drops the note when the click provably never dispatched', async () => {
    const t = setup()
    const base = t.fake.session.input.bind(t.fake.session)
    ;(t.fake.session as { input: BrowserSession['input'] }).input = ((
      id: number,
    ) => ({
      ...base(id),
      click: async () => {
        throw new Error('Stale ref e1 (button "Send"); take a new snapshot.')
      },
    })) as unknown as BrowserSession['input']
    const failed = await t.run({ kind: 'click', ref: 'e1' })
    expect(failed.isError).toBe(true)
    expect(t.ledger?.entries()).toEqual([])
  })

  it('keeps an unknown note when the click failed after it may have dispatched', async () => {
    const t = setup()
    const base = t.fake.session.input.bind(t.fake.session)
    ;(t.fake.session as { input: BrowserSession['input'] }).input = ((
      id: number,
    ) => ({
      ...base(id),
      click: async () => {
        throw new Error('Input.dispatchMouseEvent timed out')
      },
    })) as unknown as BrowserSession['input']
    await t.run({ kind: 'click', ref: 'e1' })
    expect(t.ledger?.entries()[0]).toMatchObject({ status: 'unknown' })
    const again = await t.run({ kind: 'click', ref: 'e1' })
    expect(textOf(again)).toContain('never confirmed')
  })

  it('without a ledger, behaves exactly as before', async () => {
    const t = setup(null)
    // Count page reads for classification: there must be none.
    const observe = t.fake.session.observe.bind(t.fake.session)
    let probes = 0
    ;(t.fake.session as { observe: BrowserSession['observe'] }).observe = ((
      id: number,
    ) => {
      const observer = observe(id)
      return {
        ...observer,
        diff: observer.diff,
        resolveRef: async (ref: string) => {
          probes++
          return observer.resolveRef(ref)
        },
      }
    }) as unknown as BrowserSession['observe']
    for (let i = 0; i < 2; i++) {
      const result = await t.run({ kind: 'click', ref: 'e1' })
      expect(textOf(result)).toContain('ok (click)')
      expect(result.isError).toBeFalsy()
    }
    expect(t.clicks()).toBe(2)
    expect(probes).toBe(0)
  })

  it('does not act when it cannot write the action down first', async () => {
    const t = setup()
    const broken = new MemoryActionLedger()
    broken.start = async () => {
      throw new Error('disk gone')
    }
    const result = await t.run(
      { kind: 'click', ref: 'e1' },
      { actionLedger: broken },
    )
    expect(result.isError).toBe(true)
    expect(textOf(result)).toContain('was not run')
    expect(textOf(result)).toContain('could not write')
    expect(result.structuredContent).toMatchObject({
      code: ACTION_NOT_NOTED_CODE,
      label: 'Send',
      site: 'https://mail.example',
    })
    expect(t.clicks()).toBe(0)
    // An action that commits nothing needs no note.
    const plain = await t.run(
      { kind: 'click', ref: 'e2' },
      { actionLedger: broken },
    )
    expect(plain.isError).toBeFalsy()
  })

  it('acts without a saved note in Auto and Manual once the user said yes', async () => {
    const t = setup()
    const broken = unsavable()
    const click = (args: Record<string, unknown> = {}, attended = true) =>
      t.run(
        { kind: 'click', ref: 'e1', ...args },
        { actionLedger: broken, attended, fullAccess: false },
      )
    const refused = textOf(await click())
    expect(refused).toContain('ask_user')
    expect(refused).toContain('Only if they say yes')
    expect(refused).toContain('repeat: true')
    expect(t.clicks()).toBe(0)

    const done = await click({ repeat: true })
    expect(done.isError).toBeFalsy()
    expect(textOf(done)).toContain('could not save its note of "Send"')
    expect(t.clicks()).toBe(1)
    // The note is in memory, so a later retry is still caught.
    expect((await click()).structuredContent).toMatchObject({
      code: REPEAT_COMMIT_CODE,
    })

    // Nobody is there to say yes in a scheduled run.
    const alone = await click({ ref: 'e1', repeat: true }, false)
    expect(textOf(alone)).toContain('report this step as blocked')
    expect(textOf(alone)).not.toContain('ask_user')
    expect(textOf(alone)).toContain('repeat: true does not help')
    expect(t.clicks()).toBe(1)
  })

  it('acts in Full access when it cannot write the action down', async () => {
    for (const attended of [true, false]) {
      const t = setup()
      const broken = unsavable()
      const click = (args: Record<string, unknown> = {}) =>
        t.run(
          { kind: 'click', ref: 'e1', ...args },
          { actionLedger: broken, attended, fullAccess: true },
        )
      const first = await click()
      expect(first.isError).toBeFalsy()
      expect(t.clicks()).toBe(1)
      expect(textOf(first)).toContain('ok (click)')
      expect(textOf(first)).toContain('could not save its note of "Send"')
      expect(textOf(first)).toContain('Say at the end')
      expect((await click()).structuredContent).toMatchObject({
        code: REPEAT_COMMIT_CODE,
      })
      expect((await click({ repeat: true })).isError).toBeFalsy()
      expect(t.clicks()).toBe(2)
      // An ordinary click needs no note, so it has nothing to say.
      const plain = await click({ ref: 'e2' })
      expect(plain.isError).toBeFalsy()
      expect(textOf(plain)).not.toContain('note')
    }
  })

  it('tells a Full access agent to go on without the step when its note cannot be written', async () => {
    const broken = new MemoryActionLedger()
    broken.start = async () => {
      throw new Error('disk gone')
    }
    const outcome = await runLedgered(
      broken,
      'c1',
      { key: 'k', label: 'Send', site: MAIL },
      { kind: 'click', fullAccess: true, attended: true },
      async () => ({ value: 'ok', ran: true }),
    )
    if (!('refused' in outcome)) throw new Error('expected a refusal')
    const text = textOf(outcome.refused)
    expect(text).toContain('go on without this step')
    expect(text).not.toMatch(/ask_user|ask the user/i)
  })

  it('says that the note is missing when the action then failed', async () => {
    const t = setup()
    const base = t.fake.session.input.bind(t.fake.session)
    ;(t.fake.session as { input: BrowserSession['input'] }).input = ((
      id: number,
    ) => ({
      ...base(id),
      click: async () => {
        throw new Error('Input.dispatchMouseEvent timed out')
      },
    })) as unknown as BrowserSession['input']
    const broken: ActionLedger = new MemoryActionLedger()
    broken.start = async () => 'in-memory'
    const failed = await t.run(
      { kind: 'click', ref: 'e1' },
      { actionLedger: broken, fullAccess: true },
    )
    expect(failed.isError).toBe(true)
    expect(textOf(failed)).toContain('timed out')
    expect(textOf(failed)).toContain('could not save its note of "Send"')
  })

  it('lets ordinary actions go on in every mode when nothing can be saved', async () => {
    const broken = new MemoryActionLedger()
    for (const method of ['find', 'start', 'settle', 'discard'] as const) {
      broken[method] = async () => {
        throw new Error('disk gone')
      }
    }
    for (const fullAccess of [true, false, undefined]) {
      const t = setup()
      const base = t.fake.session.input.bind(t.fake.session)
      const nothing = async () => undefined
      ;(t.fake.session as { input: BrowserSession['input'] }).input = ((
        id: number,
      ) => ({
        ...base(id),
        hover: nothing,
        scroll: nothing,
        type: nothing,
        fill: nothing,
      })) as unknown as BrowserSession['input']
      t.focus('input[name="q"]')
      for (const args of [
        { kind: 'click', ref: 'e2' },
        { kind: 'click', ref: 'e3' },
        { kind: 'click_at', x: 1, y: 1 },
        { kind: 'hover', ref: 'e1' },
        { kind: 'scroll', direction: 'down' },
        { kind: 'fill', ref: 'e5', value: 'boots' },
        { kind: 'type', text: 'boots' },
        { kind: 'press', key: 'Tab' },
        { kind: 'press', key: 'Enter' },
      ]) {
        const result = await t.run(args, { actionLedger: broken, fullAccess })
        expect([args, textOf(result), result.isError ?? false]).toEqual([
          args,
          expect.stringContaining(`ok (${args.kind})`),
          false,
        ])
      }
    }
  })

  it('still answers when only the outcome cannot be written down', async () => {
    const t = setup()
    const ledger = new MemoryActionLedger()
    ledger.settle = async () => {
      throw new Error('disk gone')
    }
    const result = await t.run(
      { kind: 'click', ref: 'e1' },
      { actionLedger: ledger },
    )
    expect(result.isError).toBeFalsy()
    // The note stays "started", so a repeat is refused all the same.
    expect(
      (await t.run({ kind: 'click', ref: 'e1' }, { actionLedger: ledger }))
        .isError,
    ).toBe(true)
    expect(t.clicks()).toBe(1)
  })

  it('checks or asks instead of acting when its notes were lost', async () => {
    const t = setup()
    const ledger = new MemoryActionLedger([], { notesLostAt: Date.now() })
    const click = (extra: Record<string, unknown>, attended?: boolean) =>
      t.run(
        { kind: 'click', ref: 'e1', ...extra },
        { actionLedger: ledger, attended },
      )
    const first = await click({})
    expect(first.isError).toBe(true)
    expect(first.structuredContent).toMatchObject({
      code: ACTION_NOTES_LOST_CODE,
      label: 'Send',
      site: 'https://mail.example',
    })
    expect(textOf(first)).toContain('Check the real site first')
    expect(textOf(first)).toContain('ask the user with the ask_user tool')
    expect(textOf(await click({}, false))).toContain(
      'report this step as blocked',
    )
    expect(t.clicks()).toBe(0)
    expect((await click({ repeat: true })).isError).toBeFalsy()
    expect(t.clicks()).toBe(1)
    expect((await click({})).structuredContent).toMatchObject({
      code: REPEAT_COMMIT_CODE,
    })
  })

  // Scheduled runs too (attended: false).
  for (const attended of [true, false, undefined]) {
    it(`never asks or stops in Full access (attended: ${attended})`, async () => {
      const t = setup()
      const lost = new MemoryActionLedger([], { notesLostAt: Date.now() })
      const known = new MemoryActionLedger()
      const click = (ledger: MemoryActionLedger, repeat?: boolean) =>
        t.run(
          { kind: 'click', ref: 'e1', ...(repeat && { repeat }) },
          { actionLedger: ledger, attended, fullAccess: true },
        )
      expect(textOf(await click(known))).not.toContain('older notes')
      // Lost notes may hold this action: it runs at once and says so.
      const first = await click(lost)
      expect(first.isError).toBeFalsy()
      expect(t.clicks()).toBe(2)
      expect(textOf(first)).toContain('ok (click)')
      expect(textOf(first)).toContain('older notes are damaged or cannot be')
      expect(textOf(first)).toContain('already done in an earlier session')
      expect(textOf(first)).toContain('check the real site')
      expect(textOf(first)).not.toMatch(/\b(ask|ask_user|stop|blocked)\b/i)
      // Both have a note by now, which stops a real repeat.
      for (const ledger of [lost, known]) {
        const before = t.clicks()
        const refused = await click(ledger)
        expect(refused.structuredContent).toMatchObject({
          code: REPEAT_COMMIT_CODE,
        })
        const text = textOf(refused)
        expect(text).toContain('Check the real site first')
        expect(text).toContain('call act again with repeat: true')
        expect(text).toContain('do not risk doing it twice')
        expect(text).toContain('go on with the rest of the work')
        expect(text).toContain('say so clearly at the end')
        expect(text).not.toMatch(/\b(ask|ask_user|stop|blocked|report)\b/i)
        expect(t.clicks()).toBe(before)
        expect((await click(ledger, true)).isError).toBeFalsy()
        expect(t.clicks()).toBe(before + 1)
      }
    })
  }

  it('runs an action once in Full access when notes were lost and it is asked for twice at once', async () => {
    const t = setup(new MemoryActionLedger([], { notesLostAt: Date.now() }))
    const click = () =>
      t.run({ kind: 'click', ref: 'e1' }, { fullAccess: true })
    const results = await Promise.all([click(), click()])
    expect(results.filter((result) => result.isError)).toHaveLength(1)
    expect(t.clicks()).toBe(1)
  })

  it('asks as before outside Full access and when the mode is not known', async () => {
    for (const fullAccess of [false, undefined]) {
      const t = setup()
      const click = (attended?: boolean) =>
        t.run({ kind: 'click', ref: 'e1' }, { fullAccess, attended })
      await click()
      expect(textOf(await click())).toContain('ask the user with the ask_user')
      expect(textOf(await click(false))).toContain(
        'report this step as blocked',
      )
    }
  })

  it('runs an action once when it is asked for twice at the same moment', async () => {
    const t = setup()
    const results = await Promise.all([
      t.run({ kind: 'click', ref: 'e1' }),
      t.run({ kind: 'click', ref: 'e1' }),
    ])
    expect(results.filter((result) => result.isError)).toHaveLength(1)
    expect(t.clicks()).toBe(1)
  })
})

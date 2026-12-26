import { describe, expect, it } from 'bun:test'
import { act } from './act'
import { ACCESS_MODE_CHANGED_CODE } from './act-commit-guard'
import { MemoryActionLedger } from './action-ledger'
import { createFakeBrowser } from './fake-browser.test-support'
import { executeTool, type ToolContext } from './framework'

const SHOP = 'https://shop.example/cart'
const PAGE =
  '<html><body><button data-ref="e1">Place order</button></body></html>'

/** An order whose note is written only when the test says so. */
function setup() {
  const fake = createFakeBrowser({ [SHOP]: PAGE })
  const page = fake.open(SHOP)
  const ledger = new MemoryActionLedger()
  const start = ledger.start.bind(ledger)
  let asked = () => {}
  const waiting = new Promise<void>((resolve) => {
    asked = resolve
  })
  let write = () => {}
  const written = new Promise<void>((resolve) => {
    write = resolve
  })
  ledger.start = async (entry, options) => {
    asked()
    await written
    return start(entry, options)
  }
  const order = (extra: Partial<ToolContext> = {}, args = {}) =>
    executeTool(
      act,
      { page, kind: 'click', ref: 'e1', diff: 'none', ...args },
      { session: fake.session, actionLedger: ledger, ...extra },
    )
  return {
    fake,
    page,
    ledger,
    order,
    waiting,
    write,
    clicks: () => fake.inputCalls.length,
  }
}

/** Long enough for a click that nobody waits for any more. */
const settled = () => Bun.sleep(30)

describe('an order that waits for its note', () => {
  for (const fullAccess of [true, false]) {
    it(`is not placed after Stop (Full access: ${fullAccess})`, async () => {
      const t = setup()
      const stop = new AbortController()
      const order = t.order({ fullAccess, signal: stop.signal })
      await t.waiting
      stop.abort(new DOMException('Stopped', 'AbortError'))
      await expect(order).rejects.toThrow('Stopped')
      t.write()
      await settled()
      expect(t.clicks()).toBe(0)
      // It never ran, so it must not look done to the next try.
      expect(t.ledger.entries()).toEqual([])
    })
  }

  it('is not placed on a tab that was closed, and can be placed on another', async () => {
    const t = setup()
    const order = t.order()
    await t.waiting
    await t.fake.session.pages.close(t.page)
    t.write()
    const result = await order
    expect(result.isError).toBe(true)
    expect(JSON.stringify(result.content)).toContain('the tab was closed')
    expect(t.ledger.entries()).toEqual([])
    const page = t.fake.open(SHOP)
    expect((await t.order({}, { page })).isError).toBeFalsy()
    expect(t.clicks()).toBe(1)
  })

  it('asks when the access mode became stricter meanwhile', async () => {
    const t = setup()
    let stricter: string | undefined
    const stricterAccessMode = () => stricter
    const order = t.order({ fullAccess: true, stricterAccessMode })
    await t.waiting
    stricter = 'manual'
    t.write()
    const result = await order
    expect(result.isError).toBe(true)
    expect(result.structuredContent).toMatchObject({
      code: ACCESS_MODE_CHANGED_CODE,
      label: 'Place order',
    })
    expect(JSON.stringify(result.content)).toContain('ask_user')
    expect(t.clicks()).toBe(0)
    expect(t.ledger.entries()).toEqual([])
    // Once the user said yes, the same click goes through.
    expect((await t.order({ fullAccess: false })).isError).toBeFalsy()
    expect(t.clicks()).toBe(1)
  })

  it('is placed when nothing changed', async () => {
    const t = setup()
    const order = t.order({ stricterAccessMode: () => undefined })
    await t.waiting
    t.write()
    expect((await order).isError).toBeFalsy()
    expect(t.clicks()).toBe(1)
    expect(t.ledger.entries()[0]?.status).toBe('done')
  })
})

it('a repeat that Stop called off leaves the note of the first order', async () => {
  const t = setup()
  t.write()
  await t.order()
  const stop = new AbortController()
  const start = t.ledger.start
  t.ledger.start = async (entry, options) => {
    const prior = await start(entry, options)
    stop.abort(new DOMException('Stopped', 'AbortError'))
    return prior
  }
  await expect(
    t.order({ signal: stop.signal }, { repeat: true }),
  ).rejects.toThrow('Stopped')
  await settled()
  expect(t.clicks()).toBe(1)
  expect(t.ledger.entries()).toMatchObject([{ status: 'done' }])
  expect((await t.order()).isError).toBe(true)
  expect(t.clicks()).toBe(1)
})

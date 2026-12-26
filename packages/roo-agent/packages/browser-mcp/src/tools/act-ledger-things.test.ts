import { describe, expect, it } from 'bun:test'
import { act } from './act'
import { MemoryActionLedger } from './action-ledger'
import { createFakeBrowser } from './fake-browser.test-support'
import { executeTool } from './framework'

const URL = 'https://social.example/requests'

/** A page app: the address stays the same whatever the page shows. */
function open(body: string) {
  const fake = createFakeBrowser({ [URL]: `<html><body>${body}</body></html>` })
  const page = fake.open(URL)
  const ledger = new MemoryActionLedger()
  const click = async (ref: string, repeat = false, fullAccess = false) => {
    const before = fake.inputCalls.length
    await executeTool(
      act,
      { page, diff: 'none', kind: 'click', ref, repeat },
      { session: fake.session, actionLedger: ledger, fullAccess },
    )
    return fake.inputCalls.length > before ? 'ran' : 'refused'
  }
  const show = (html: string) => {
    const doc = fake.pages.get(page)?.document as Document
    doc.body.innerHTML = html
  }
  return { click, show, ledger }
}

const card = (name: string, label = 'Delete', extra = '') =>
  `<div class="col"><div class="card"><h3>${name}</h3><p>Saved ${extra}</p>
   <div class="actions"><button>Edit</button><button data-ref="${name}">${label}</button></div></div></div>`
const cards = (names: string[], label?: string) =>
  `<main><h1>Things</h1><div class="grid">${names.map((name) => card(name, label)).join('')}</div></main>`

describe('the same button on two things of one page', () => {
  for (const label of ['Delete', 'Reply', 'Confirm']) {
    it(`"${label}" runs for each thing, once`, async () => {
      const t = open(cards(['Ann', 'Bob', 'Cy'], label))
      expect(await t.click('Ann')).toBe('ran')
      expect(await t.click('Bob')).toBe('ran')
      expect(await t.click('Cy')).toBe('ran')
      for (const name of ['Ann', 'Bob', 'Cy']) {
        expect(await t.click(name)).toBe('refused')
      }
    })
  }

  it('is told apart while the list gets shorter, down to the last one', async () => {
    const t = open(cards(['Ann', 'Bob', 'Cy']))
    expect(await t.click('Ann')).toBe('ran')
    t.show(cards(['Bob', 'Cy']))
    expect(await t.click('Bob')).toBe('ran')
    t.show(cards(['Cy']))
    expect(await t.click('Cy')).toBe('ran')
    expect(await t.click('Cy')).toBe('refused')
  })

  it('is told apart in a long list, and by picture or link', async () => {
    const names = Array.from({ length: 60 }, (_, i) => `n${i}`)
    const t = open(cards(names))
    for (const name of names) expect(await t.click(name)).toBe('ran')
    const photo = (id: string) =>
      `<div class="photo"><a href="/p/${id}"><img src="/${id}.jpg"></a><span role="button" data-ref="${id}">Delete</span></div>`
    const p = open(`<div>${photo('a')}${photo('b')}</div>`)
    expect(await p.click('a')).toBe('ran')
    expect(await p.click('b')).toBe('ran')
    expect(await p.click('a')).toBe('refused')
  })
})

describe('a real repeat never looks new', () => {
  it('after the others are gone or new ones came', async () => {
    const t = open(cards(['Ann', 'Bob']))
    expect(await t.click('Ann')).toBe('ran')
    t.show(cards(['Ann']))
    expect(await t.click('Ann')).toBe('refused')
    t.show(cards(['New', 'Ann']))
    expect(await t.click('Ann')).toBe('refused')

    const lone = open(cards(['Ann']))
    expect(await lone.click('Ann')).toBe('ran')
    lone.show(cards(['Ann', 'Bob']))
    expect(await lone.click('Ann')).toBe('refused')
  })

  it('when the thing now shows a message or another button', async () => {
    const t = open(cards(['Ann', 'Bob']))
    expect(await t.click('Ann')).toBe('ran')
    t.show(
      `<main><div class="toast">Could not delete</div><div class="grid">${card('Ann', 'Delete', '- failed, try again')}${card('Bob')}</div></main>`,
    )
    expect(await t.click('Ann')).toBe('refused')
  })

  it('when two things cannot be told apart by what they show', async () => {
    const same =
      '<div class="card"><p>Draft</p><button data-ref="X">Delete</button></div>'
    const t = open(
      `<div>${same.replace('X', 'a')}${same.replace('X', 'b')}</div>`,
    )
    expect(await t.click('a')).toBe('ran')
    expect(await t.click('b')).toBe('refused')
    // The way on, also in Full access.
    expect(await t.click('b', true, true)).toBe('ran')
  })

  it('when the only button belongs to a page that shows something else now', async () => {
    const view = (text: string) =>
      `<main><h1>${text}</h1><button data-ref="b">Confirm</button></main>`
    const t = open(view('Pay $50'))
    expect(await t.click('b')).toBe('ran')
    t.show(view('Something went wrong. Pay $50'))
    expect(await t.click('b')).toBe('refused')
  })

  it('with a second button for the same order elsewhere on the page', async () => {
    for (const label of ['Place order', 'Pay now', 'Buy now', 'Confirm']) {
      const t = open(
        `<main><div class="top"><p>Total $20</p><button data-ref="top">${label}</button></div>
         <div class="items"><p>Shoes</p></div>
         <div class="bottom"><p>By ordering you agree</p><button data-ref="bottom">${label}</button></div></main>`,
      )
      expect(await t.click('top')).toBe('ran')
      expect(await t.click('bottom')).toBe('refused')
    }
    // Money is never told apart, even in blocks that look alike.
    for (const label of ['Place order', 'Pay now', 'Confirm and pay']) {
      const t = open(cards(['Total $20', 'You agree'], label))
      expect(await t.click('Total $20')).toBe('ran')
      expect(await t.click('You agree')).toBe('refused')
    }
  })

  it('for a note from before things were told apart', async () => {
    const t = open(cards(['Ann', 'Bob']))
    await t.click('Ann')
    const [note] = t.ledger.entries()
    if (!note?.place) throw new Error('expected a place')
    const { place, ...old } = { ...note, key: note.place.group }
    const ledger = new MemoryActionLedger([old])
    expect(
      await ledger.start({ ...note, startedAt: Date.now() }, { once: true }),
    ).toMatchObject({ key: old.key })
  })
})

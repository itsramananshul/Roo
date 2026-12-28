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
    // linkedom does not set `checked` from the attribute, as a browser does.
    for (const box of doc.querySelectorAll('input')) {
      box.checked = box.hasAttribute('checked')
    }
  }
  show(body)
  return {
    click,
    show,
    ledger,
    doc: () => fake.pages.get(page)?.document as Document,
    fire: (target: Element, type: string) => {
      const pageWindow = fake.pages.get(page)?.window as unknown as {
        Event: typeof Event
      }
      target.dispatchEvent(new pageWindow.Event(type, { bubbles: true }))
    },
  }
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

describe('a message or a selection outside a form', () => {
  const composer = (text: string, search = '') =>
    `<main><input type="search" value="${search}"><div><div contenteditable="true">${text}</div><button aria-label="Send" data-ref="s"></button></div></main>`

  it('sends a second, different message, and each one only once', async () => {
    const t = open(composer('Hi Anna, see you at 5'))
    expect(await t.click('s')).toBe('ran')
    expect(await t.click('s')).toBe('refused')
    t.show(composer('Bring the tickets please'))
    expect(await t.click('s')).toBe('ran')
    t.show(composer('Hi Anna, see you at 5', 'anna'))
    expect(await t.click('s')).toBe('refused')
  })

  it('never lets a changed field order or pay again', async () => {
    const pay = (label: string, note: string) =>
      `<main><textarea>${note}</textarea><button data-ref="b">${label}</button></main>`
    for (const label of ['Place order', 'Pay now', 'Submit order', 'Confirm']) {
      const t = open(pay(label, ''))
      expect(await t.click('b')).toBe('ran')
      t.show(pay(label, 'Ring twice'))
      expect(await t.click('b')).toBe('refused')
    }
  })

  const mail = (names: string[], ticked: string[]) =>
    `<main><div><button data-ref="d">Delete</button></div><ul>${names
      .map(
        (name) =>
          `<li><input type="checkbox"${ticked.includes(name) ? ' checked' : ''}>${name}</li>`,
      )
      .join('')}</ul></main>`

  it('deletes the next ticked mail, and each one only once', async () => {
    const t = open(mail(['Ann', 'Bob', 'Cy'], ['Ann']))
    expect(await t.click('d')).toBe('ran')
    expect(await t.click('d')).toBe('refused')
    t.show(mail(['Bob', 'Cy'], ['Bob']))
    expect(await t.click('d')).toBe('ran')
    expect(await t.click('d')).toBe('refused')
  })

  it('knows ticks made of other elements, as mail sites have them', async () => {
    const rows = (ticked: string) =>
      `<main><div role="button" data-ref="d">Delete</div><table>${['Ann', 'Bob']
        .map(
          (name) =>
            `<tr><td><div role="checkbox" aria-checked="${name === ticked}"></div></td><td>${name}</td></tr>`,
        )
        .join('')}</table></main>`
    const t = open(rows('Ann'))
    expect(await t.click('d')).toBe('ran')
    t.show(rows('Bob'))
    expect(await t.click('d')).toBe('ran')
    expect(await t.click('d')).toBe('refused')
  })

  it('does not delete again when the ticks are gone or the mail changed', async () => {
    const t = open(mail(['Ann', 'Bob'], ['Ann']))
    expect(await t.click('d')).toBe('ran')
    t.show(mail(['Ann', 'Bob'], []))
    expect(await t.click('d')).toBe('refused')
    t.show(mail(['Ann - failed', 'Bob'], ['Ann - failed']))
    expect(await t.click('d')).toBe('refused')
  })
})

describe('the same buy button on two products', () => {
  const ORIGIN = 'https://shop.example'
  /** Clicks "Buy now" on each page in turn, in one tab. */
  async function buy(pages: Array<[path: string, body: string]>) {
    const site = Object.fromEntries(
      pages.map(([path, body]) => [
        ORIGIN + path,
        `<html><body>${body}</body></html>`,
      ]),
    )
    const fake = createFakeBrowser(site)
    const actionLedger = new MemoryActionLedger()
    const page = fake.open(ORIGIN + pages[0]?.[0])
    const ran: boolean[] = []
    for (const [path] of pages) {
      await fake.session.nav(page).goto(ORIGIN + path)
      const before = fake.inputCalls.length
      await executeTool(
        act,
        { page, diff: 'none', kind: 'click', ref: 'b' },
        { session: fake.session, actionLedger },
      )
      ran.push(fake.inputCalls.length > before)
    }
    return ran
  }
  const button = '<button data-ref="b">Buy now</button>'
  const form = (hidden = '') => `<form>${hidden}${button}</form>`
  const product = (id: number) =>
    form(`<input type="hidden" name="product" value="${id}">`)

  it('buys each of them once, told apart by the address', async () => {
    expect(
      await buy([
        ['/item?id=1', button],
        ['/item?id=2', button],
        ['/item?utm_source=mail&id=1', button],
        ['/cartoons?id=1', button],
        ['/cartoons?id=2', button],
      ]),
    ).toEqual([true, true, false, true, true])
    expect(
      await buy([
        ['/products/shoes', form()],
        ['/products/hat', form()],
        ['/products/shoes?from=cart', form()],
      ]),
    ).toEqual([true, true, false])
  })

  it('buys each of them once, told apart by a hidden product number', async () => {
    expect(
      await buy([
        ['/p/1', product(1)],
        ['/p/2', product(2)],
        ['/deals', product(1)],
      ]),
    ).toEqual([true, true, false])
  })

  it('does not take a new session or checkout number for a new product', async () => {
    const token = (value: string) =>
      form(`<input type="hidden" name="csrf" value="${value}">`)
    expect(
      await buy([
        ['/deal?session=1', token('a')],
        ['/deal?session=2', token('b')],
      ]),
    ).toEqual([true, false])
    expect(
      await buy([
        ['/checkout?id=1', button],
        ['/checkout?id=2', button],
      ]),
    ).toEqual([true, false])
    const pay = button.replace('Buy now', 'Place order')
    expect(
      await buy([
        ['/order?id=1', pay],
        ['/order?id=2', pay],
      ]),
    ).toEqual([true, false])
  })

  it('tells translated buy buttons apart by product too', async () => {
    for (const label of ['Jetzt kaufen', 'Acheter', 'Comprar ahora']) {
      const button = `<button data-ref="b">${label}</button>`
      const withProduct = (id: number) =>
        `<form><input type="hidden" name="product" value="${id}">${button}</form>`
      expect(
        await buy([
          ['/p/1', withProduct(1)],
          ['/p/2', withProduct(2)],
          ['/deals', withProduct(1)],
        ]),
      ).toEqual([true, true, false])
    }
  })
})

describe('messages and deletes with buttons in another language', () => {
  const composer = (label: string, text: string) =>
    `<main><input type="search"><div><div contenteditable="true">${text}</div><button aria-label="${label}" data-ref="s"></button></div></main>`

  it('sends each message once with a translated send button', async () => {
    for (const label of ['Senden', 'Envoyer', 'Enviar', 'Отправить']) {
      const t = open(composer(label, 'Hi Anna, see you at 5'))
      expect(await t.click('s')).toBe('ran')
      expect(await t.click('s')).toBe('refused')
      t.show(composer(label, 'Bring the tickets please'))
      expect(await t.click('s')).toBe('ran')
      t.show(composer(label, 'Hi Anna, see you at 5'))
      expect(await t.click('s')).toBe('refused')
    }
  })

  it('deletes each thing once with a translated delete button', async () => {
    for (const label of ['Löschen', 'Supprimer', 'Eliminar', 'Удалить']) {
      const t = open(cards(['Ann', 'Bob'], label))
      expect(await t.click('Ann')).toBe('ran')
      expect(await t.click('Bob')).toBe('ran')
      expect(await t.click('Ann')).toBe('refused')
    }
  })
})

describe('the same delete button in a dialog or a small form', () => {
  const dialog = (text: string, form = false) => {
    const button = '<button data-ref="d">Delete</button>'
    return `<main><h1>Files</h1></main><div role="dialog"><p>${text}</p>${form ? `<form>${button}</form>` : button}</div>`
  }

  it('deletes the next thing a dialog asks about, and each one only once', async () => {
    for (const form of [false, true]) {
      const t = open(dialog('Delete report.pdf?', form))
      expect(await t.click('d')).toBe('ran')
      t.show(dialog('Delete photo.jpg?', form))
      expect(await t.click('d')).toBe('ran')
      expect(await t.click('d')).toBe('refused')
      t.show(dialog('Delete report.pdf?', form))
      expect(await t.click('d')).toBe('refused')
    }
  })

  it('goes by the row, not the whole dialog, when the dialog holds a list', async () => {
    const list = (names: string[]) =>
      `<div role="dialog"><ul>${names.map((name) => `<li>${name} <button data-ref="${name}">Delete</button></li>`).join('')}</ul></div>`
    const t = open(list(['Ann', 'Bob']))
    expect(await t.click('Ann')).toBe('ran')
    expect(await t.click('Bob')).toBe('ran')
    t.show(list(['Ann']))
    expect(await t.click('Ann')).toBe('refused')
  })

  const row = (id: string, action: string, hidden: string, token = 'x') =>
    `<div><form action="${action}"><input type="hidden" name="csrf_token" value="${token}">${hidden}<button data-ref="${id}">Delete</button></form></div>`

  it('deletes each row by its address or hidden number, once', async () => {
    const byAddress = (id: string, token?: string) =>
      row(id, `/users/${id}`, '', token)
    const byNumber = (id: string, token?: string) =>
      row(id, '/delete', `<input type="hidden" name="id" value="${id}">`, token)
    for (const make of [byAddress, byNumber]) {
      const t = open(make('1') + make('2'))
      expect(await t.click('1')).toBe('ran')
      expect(await t.click('2')).toBe('ran')
      // A new token on the next load is not a new row.
      t.show(make('1', 'y') + make('2', 'y'))
      expect(await t.click('1')).toBe('refused')
      expect(await t.click('2')).toBe('refused')
    }
  })

  it('deletes each table row of one large form, once', async () => {
    const t = open(
      `<form><table>${['Ann', 'Bob'].map((name) => `<tr><td>${name}</td><td><button data-ref="${name}">Delete</button></td></tr>`).join('')}</table></form>`,
    )
    expect(await t.click('Ann')).toBe('ran')
    expect(await t.click('Bob')).toBe('ran')
    expect(await t.click('Ann')).toBe('refused')
  })

  it('never lets changed words in a dialog order or pay again', async () => {
    for (const label of ['Place order', 'Pay now', 'Confirm', 'Submit']) {
      const pay = (text: string) =>
        dialog(text).replace('>Delete<', `>${label}<`)
      const t = open(pay('Total $20'))
      expect(await t.click('d')).toBe('ran')
      t.show(pay('Something went wrong. Total $20'))
      expect(await t.click('d')).toBe('refused')
    }
  })
})

describe('a delete in a plain pop-up without a dialog role', () => {
  const page = `<main><button data-ref="open">Delete</button></main>`
  const withModal = `${page}<div class="modal"><p>Really delete?</p><button data-ref="confirm">Delete</button></div>`

  it('runs the pop-up Delete once after the button that opened it', async () => {
    const t = open(page)
    expect(await t.click('open')).toBe('ran')
    t.show(withModal)
    expect(await t.click('confirm')).toBe('ran')
    expect(await t.click('confirm')).toBe('refused')
  })

  it('runs the pop-up Delete once when it was already in the page', async () => {
    const t = open(withModal)
    expect(await t.click('open')).toBe('ran')
    expect(await t.click('confirm')).toBe('ran')
    expect(await t.click('confirm')).toBe('refused')
  })
})

describe('a form corrected after it was rejected', () => {
  const signUp = (pw: string) =>
    `<main><form action="/signup"><input name="email" value="me@example.com"><input type="password" name="pw" value="${pw}"><button data-ref="b">Create account</button></form></main>`
  const application = `<main><form action="/apply"><input name="name" value="Ann"><input type="file" name="cv"><button data-ref="b">Submit application</button></form></main>`

  it('sends a corrected password and then refuses an unchanged retry', async () => {
    const t = open(signUp('short'))
    expect(await t.click('b')).toBe('ran')
    const input = t.doc().querySelector('input[name="pw"]') as HTMLInputElement
    input.value = 'long enough password'
    t.fire(input, 'input')
    expect(await t.click('b')).toBe('ran')
    expect(await t.click('b')).toBe('refused')
  })

  it('sends an application with an added file and then refuses an unchanged retry', async () => {
    const t = open(application)
    expect(await t.click('b')).toBe('ran')
    const input = t
      .doc()
      .querySelector('input[type="file"]') as HTMLInputElement
    Object.defineProperty(input, 'files', {
      value: [{ name: 'cv.pdf', size: 1234 }],
      configurable: true,
    })
    expect(await t.click('b')).toBe('ran')
    expect(await t.click('b')).toBe('refused')
  })
})

describe("a Pay button inside another site's frame", () => {
  it('is refused on a second coordinate click', async () => {
    const top = 'http://127.0.0.1/shop'
    const frame = 'http://pay.localhost/pay'
    const fake = createFakeBrowser({
      [top]:
        '<html><body><iframe data-ref="f" data-at="40,50" data-frame="frame-1" data-box="30,40,100,80"></iframe></body></html>',
    })
    const page = fake.open(top)
    const bank = createFakeBrowser({
      [frame]:
        '<html><body><button data-ref="pay" data-at="10,10">Pay</button></body></html>',
    })
    const bankPage = bank.open(frame)
    const bankSession = (await bank.session.pages.getSession(bankPage)).session
    const observe = fake.session.observe.bind(fake.session)
    type Observe = typeof fake.session.observe
    ;(fake.session as unknown as { observe: Observe }).observe = ((
      id: number,
    ) => ({
      ...observe(id),
      ownFrameSession: (frameId: string) =>
        id === page && frameId === 'frame-1' ? bankSession : undefined,
    })) as unknown as Observe
    const ledger = new MemoryActionLedger()
    const click = async () => {
      const before = fake.inputCalls.length
      await executeTool(
        act,
        { page, diff: 'none', kind: 'click_at', x: 40, y: 50 },
        { session: fake.session, actionLedger: ledger },
      )
      return fake.inputCalls.length > before ? 'ran' : 'refused'
    }
    expect(await click()).toBe('ran')
    expect(await click()).toBe('refused')
  })
})

describe('a Send button whose name is in its picture', () => {
  for (const button of [
    '<button data-ref="s"><img alt="Send" src="/send.png"></button>',
    '<button data-ref="s"><svg role="img"><title>Send</title><circle r="5"/></svg></button>',
  ]) {
    it(`is guarded once: ${button.includes('<img') ? 'img alt' : 'svg title'}`, async () => {
      const t = open(
        `<main><form><input name="msg" value="Hi"><span>${button}</span></form></main>`,
      )
      expect(await t.click('s')).toBe('ran')
      expect(await t.click('s')).toBe('refused')
    })
  }
})

describe('typing text that ends with a line end', () => {
  const URL = 'https://forum.example/new'
  function page(body = '') {
    const fake = createFakeBrowser({
      [URL]: `<html><body><form action="/post"><input name="msg" data-ref="m" data-at="10,10">${body}<button data-ref="b">Post</button></form></body></html>`,
    })
    const id = fake.open(URL)
    const ledger = new MemoryActionLedger()
    const run = async (args: Record<string, unknown>) => {
      const before = fake.inputCalls.length
      await executeTool(
        act,
        { page: id, diff: 'none', ...args },
        { session: fake.session, actionLedger: ledger },
      )
      return fake.inputCalls.length > before ? 'ran' : 'refused'
    }
    const focus = (selector: string) => {
      const doc = fake.pages.get(id)?.document as Document
      Object.defineProperty(doc, 'activeElement', {
        value: doc.querySelector(selector),
        configurable: true,
      })
    }
    return { run, focus }
  }

  it('guards type with a line end, and lets plain text run', async () => {
    const t = page()
    t.focus('input[name="msg"]')
    expect(await t.run({ kind: 'type', text: 'Great post\n' })).toBe('ran')
    expect(await t.run({ kind: 'type', text: 'Great post\n' })).toBe('refused')
    expect(await t.run({ kind: 'type', text: 'plain' })).toBe('ran')
    expect(await t.run({ kind: 'type', text: 'plain' })).toBe('ran')
  })

  it('guards typing a line end into a field inside a frame from another site', async () => {
    const topUrl = 'https://shop.example/embed'
    const bankUrl = 'https://pay.example/form'
    const top = createFakeBrowser({
      [topUrl]: '<html><body><iframe></iframe></body></html>',
    })
    const page = top.open(topUrl)
    const bank = createFakeBrowser({
      [bankUrl]:
        '<html><body><form action="/post"><input name="msg" data-ref="m"><button>Post</button></form></body></html>',
    })
    const bankPage = bank.open(bankUrl)
    const originalInput = top.session.input.bind(top.session)
    ;(top.session as unknown as { input: typeof top.session.input }).input = ((
      id: number,
    ) => ({
      ...originalInput(id),
      focusedNode: async () => {
        const target = await bank.session.observe(bankPage).resolveRef('m')
        return {
          session: target.session,
          backendNodeId: target.backendNodeId,
        }
      },
    })) as unknown as typeof top.session.input
    const ledger = new MemoryActionLedger()
    const type = async () => {
      const before = top.inputCalls.length
      await executeTool(
        act,
        { page, diff: 'none', kind: 'type', text: 'Great post\n' },
        { session: top.session, actionLedger: ledger },
      )
      return top.inputCalls.length > before ? 'ran' : 'refused'
    }
    expect(await type()).toBe('ran')
    expect(await type()).toBe('refused')
  })

  it('guards type_at and fill with a line end', async () => {
    const typedAt = page()
    expect(
      await typedAt.run({
        kind: 'type_at',
        x: 10,
        y: 10,
        text: 'Great post\n',
      }),
    ).toBe('ran')
    expect(
      await typedAt.run({
        kind: 'type_at',
        x: 10,
        y: 10,
        text: 'Great post\n',
      }),
    ).toBe('refused')
    const filled = page()
    expect(
      await filled.run({ kind: 'fill', ref: 'm', value: 'Great post\n' }),
    ).toBe('ran')
    expect(
      await filled.run({ kind: 'fill', ref: 'm', value: 'Great post\n' }),
    ).toBe('refused')
  })
})

describe('one open mail after the other, with the same bar above it', () => {
  const MAIL = 'https://mail.example/mail/u/0/'
  const hidden = (label: string) =>
    `<div class="bar" style="display:none"><div role="button" aria-label="${label}">x</div></div>`
  const view = (
    label: string,
    subject: string,
    text: string,
    { extra = '', bars = '' } = {},
  ) =>
    `<div role="navigation"><span>Inbox</span></div>${bars}<div role="main"><div class="bar"><div role="button" aria-label="${label}" data-ref="b">x</div></div>${extra}<h2>${subject}</h2><span>shop@example.com</span><p>${text}</p></div>`

  function reader() {
    const fake = createFakeBrowser({ [MAIL]: '<html><body></body></html>' })
    const page = fake.open(MAIL)
    const ledger = new MemoryActionLedger()
    let answer = ''
    const click = async (repeat = false) => {
      const before = fake.inputCalls.length
      const result = await executeTool(
        act,
        { page, diff: 'none', kind: 'click', ref: 'b', repeat },
        { session: fake.session, actionLedger: ledger },
      )
      answer = result.content
        .map((item) => ('text' in item ? item.text : ''))
        .join('')
      return fake.inputCalls.length > before ? 'ran' : 'refused'
    }
    const show = (address: string, html: string) => {
      const shown = fake.pages.get(page)
      if (!shown) throw new Error('no page')
      shown.url = MAIL + address
      shown.document.body.innerHTML = html
    }
    return { click, show, ledger, answer: () => answer }
  }

  for (const label of ['Delete', 'Reply', 'Löschen', '删除']) {
    it(`"${label}" runs for each mail, once`, async () => {
      const t = reader()
      const mail = (n: number) =>
        t.show(
          `#inbox/FMfcgzQXkLpR${n}`,
          view(label, 'Your receipt', `Paid on day ${n}`),
        )
      for (const n of [1, 2, 3, 4, 5]) {
        mail(n)
        expect(await t.click()).toBe('ran')
        expect(await t.click()).toBe('refused')
      }
      for (const n of [1, 3, 5]) {
        mail(n)
        expect(await t.click()).toBe('refused')
      }
    })
  }

  it('goes by number in the address, or by the heading when the address stays', async () => {
    const t = reader()
    for (const n of [1, 2, 3]) {
      t.show(
        `?_uid=${n}&_mbox=INBOX&_action=show`,
        view('Delete', 'Same', `Text ${n}`),
      )
      expect(await t.click()).toBe('ran')
      expect(await t.click()).toBe('refused')
    }
    const still = reader()
    for (const n of [1, 2, 3]) {
      still.show('', view('Delete', `Offer number ${n}`, `Text ${n}`))
      expect(await still.click()).toBe('ran')
      expect(await still.click()).toBe('refused')
    }
  })

  it('is not misled by a hidden bar of the list behind the mail', async () => {
    const t = reader()
    for (const n of [1, 2, 3]) {
      t.show(
        `#inbox/18c5f2a9${n}`,
        view('Delete', 'Same', `Text ${n}`, { bars: hidden('Delete') }),
      )
      expect(await t.click()).toBe('ran')
      expect(await t.click()).toBe('refused')
    }
  })

  it('refuses the same mail with a message, a new time or another folder', async () => {
    const t = reader()
    t.show('#inbox/18c5f2a91', view('Delete', 'Hello', '1 min ago'))
    expect(await t.click()).toBe('ran')
    for (const [address, html] of [
      ['#inbox/18c5f2a91', view('Delete', 'Hello', '2 min ago')],
      ['#all/18c5f2a91', view('Delete', 'Hello', '2 min ago')],
      ['#inbox/18c5f2a91?tab=2', view('Delete', 'Hello', '3 min ago')],
      ['#inbox/18c5f2a91', view('Delete', 'Could not delete: Hello', 'Again')],
      [
        '#inbox/18c5f2a92',
        view('Delete', 'Hello', '1 min ago', { extra: '<p>Failed</p>' }),
      ],
    ] as const) {
      t.show(address, html)
      expect(await t.click()).toBe('refused')
    }
  })

  it('refuses while the first time is not confirmed', async () => {
    for (const status of ['started', 'unknown'] as const) {
      const t = reader()
      t.show('#inbox/18c5f2a91', view('Delete', 'One', 'Text 1'))
      expect(await t.click()).toBe('ran')
      const [note] = t.ledger.entries()
      if (!note) throw new Error('expected a note')
      if (status === 'unknown') {
        await t.ledger.settle(note.callerId, note.key, 'unknown')
      } else {
        await t.ledger.start(note)
      }
      t.show('#inbox/18c5f2a92', view('Delete', 'Two', 'Text 2'))
      expect(await t.click()).toBe('refused')
    }
  })

  it('goes on by itself after the agent checked an unconfirmed first time', async () => {
    const t = reader()
    const mail = (n: number) =>
      t.show(`#inbox/18c5f2a9${n}`, view('Delete', `M ${n}`, `Text ${n}`))
    mail(1)
    await t.click()
    const [note] = t.ledger.entries()
    if (!note) throw new Error('expected a note')
    await t.ledger.settle(note.callerId, note.key, 'unknown')
    mail(2)
    expect(await t.click()).toBe('refused')
    expect(await t.click(true)).toBe('ran')
    mail(3)
    expect(await t.click()).toBe('ran')
    mail(1)
    expect(await t.click()).toBe('refused')
  })

  it('never orders, pays or confirms again because the address or the text changed', async () => {
    for (const label of [
      'Pay now',
      'Place order',
      'Confirm',
      'Submit',
      'Delete order',
      'Transfer',
    ]) {
      const t = reader()
      t.show('#order/10025/pay', view(label, 'Order 10025', 'Total $20'))
      expect(await t.click()).toBe('ran')
      // A slow answer, then the same button once more.
      expect(await t.click()).toBe('refused')
      for (const address of ['#order/10025/review', '#step2', '#ref/99887']) {
        t.show(address, view(label, 'Order 10025', 'Total $20'))
        expect(await t.click()).toBe('refused')
        t.show(address, view(label, 'Something went wrong', 'Try again'))
        expect(await t.click()).toBe('refused')
      }
    }
  })

  it('refuses a delete when only the # changed while the same thing is open', async () => {
    const t = reader()
    t.show('#order/10025/details', view('Delete', 'Order 10025', 'Shoes'))
    expect(await t.click()).toBe('ran')
    for (const [address, text] of [
      ['#order/10025/history', 'Bought on Monday'],
      ['#tab2', 'Bought on Monday'],
      ['#page/2', 'Bought on Monday'],
      ['', 'Bought on Monday'],
      ['#ref/99887766', 'Shoes'],
    ] as const) {
      t.show(address, view('Delete', 'Order 10025', text))
      expect(await t.click()).toBe('refused')
    }
  })

  it('names the way on when it may be another thing', async () => {
    const t = reader()
    t.show('', view('Confirm', 'Step 1', 'Text 1'))
    expect(await t.click()).toBe('ran')
    t.show('', view('Confirm', 'Step 2', 'Text 2'))
    expect(await t.click()).toBe('refused')
    expect(t.answer()).toContain(
      'If this is another thing (the next mail, the next step), call act again with repeat: true.',
    )
    const pay = reader()
    pay.show('', view('Pay now', 'Order', 'Total $20'))
    await pay.click()
    await pay.click()
    expect(pay.answer()).not.toContain('another thing')
  })
})

describe('a box that asks the same about every mail', () => {
  const mail = (name: string) =>
    `<main><h1>${name}</h1><p>Text of ${name}</p><button data-ref="open">Delete</button></main>`
  const boxes: Record<string, string> = {
    'a dialog with its own words':
      '<div role="dialog"><p>Are you sure?</p><button data-ref="yes">Yes, delete it</button></div>',
    'a dialog with the same word':
      '<div role="dialog"><p>Are you sure?</p><button data-ref="yes">Delete</button></div>',
    'a dialog that says Confirm':
      '<div role="dialog"><p>Delete this mail?</p><button data-ref="yes">Confirm</button></div>',
    'a box that is no dialog':
      '<div class="box"><p>Are you sure?</p><button data-ref="yes">Yes, delete it</button></div>',
  }
  for (const [name, box] of Object.entries(boxes)) {
    it(`deletes three mails, each one once: ${name}`, async () => {
      const t = open(mail('First'))
      for (const subject of ['First', 'Second', 'Third']) {
        t.show(mail(subject))
        expect(await t.click('open')).toBe('ran')
        t.show(mail(subject) + box)
        expect(await t.click('yes')).toBe('ran')
        expect(await t.click('yes')).toBe('refused')
      }
      // The same mail again is still a repeat.
      t.show(mail('Third'))
      expect(await t.click('open')).toBe('refused')
    })
  }

  it('does not order again because something was deleted in between', async () => {
    const order =
      '<div role="dialog"><p>Place this order? You can remove items first.</p><button data-ref="yes">Confirm</button></div>'
    const t = open(order)
    expect(await t.click('yes')).toBe('ran')
    t.show(mail('First'))
    expect(await t.click('open')).toBe('ran')
    t.show(order)
    expect(await t.click('yes')).toBe('refused')
  })
})

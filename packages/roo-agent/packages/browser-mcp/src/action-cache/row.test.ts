import { describe, expect, it } from 'bun:test'
import { parseHTML } from 'linkedom'
import { type CachedAction, describeAction } from './cached-action'
import { LOCATOR_FN, type LocatorBundle } from './locator'
import { type ReplayDriver, type ReplayOptions, replayActions } from './replay'
import { LIVE_ROW_FN, type LiveRow, rowTargetsExpression } from './row'

const URL_NOW = 'https://mail.example/inbox'

/** A page in linkedom that runs the same in-page code a real tab runs. */
function page(html: string) {
  const { document, window } = parseHTML(
    `<!doctype html><html><body>${html}</body></html>`,
  )
  const run = (code: string) =>
    new Function('document', 'window', `return (${code})`)(document, window)
  const elements = [...document.querySelectorAll('*')] as Element[]
  const role = (el: Element) =>
    ({ button: 'button', a: 'link', input: 'textbox' })[el.localName] ??
    'generic'
  const identity = (el: Element) => ({
    role: role(el),
    name:
      role(el) === 'generic'
        ? ''
        : (el.getAttribute('aria-label') ?? el.textContent ?? '').trim(),
  })
  const at = (id: number) => elements[id] as Element
  const record = (el: Element): LocatorBundle => {
    const raw = run(LOCATOR_FN).call(el, 120)
    return JSON.parse(
      JSON.stringify({
        ...raw,
        ...identity(el),
        xpath: undefined,
        urlPattern: URL_NOW,
      }),
    )
  }
  const done: string[] = []
  const driver: ReplayDriver = {
    currentUrl: async () => URL_NOW,
    candidates: async (bundle, strategy) => {
      const found =
        strategy === 'css'
          ? [...document.querySelectorAll(bundle.css ?? '')]
          : elements.filter(
              (el) =>
                el.localName === bundle.tag &&
                (el.textContent ?? '').trim() === bundle.text,
            )
      return found.slice(0, 5).map((el) => elements.indexOf(el as Element))
    },
    identity: async (id) => identity(at(id)),
    row: async (id, css, wanted) =>
      run(LIVE_ROW_FN).call(at(id), css ?? '', wanted ?? '') as LiveRow,
    rowTargets: async (bundle) => {
      const found = run(
        rowTargetsExpression(bundle.row ?? '', bundle.tag, bundle.text),
      ) as Element[] & { rows: string }
      const rows = found.rows.split(',')
      return [...found].map((el, i) => ({
        id: elements.indexOf(el),
        row: Number(rows[i]),
      }))
    },
    perform: async (action, id) => {
      const el = at(id as number)
      const row = el.closest('.card') ?? el.closest('li,tr') ?? el
      done.push(`${action.kind}: ${(row.textContent ?? '').trim()}`)
    },
    capture: async (id) => record(at(id)),
    settle: async () => {},
    pause: async () => {},
  }
  const pick = (selector: string, n = 0) =>
    record(document.querySelectorAll(selector)[n] as Element)
  return { driver, done, pick }
}

const list = (names: string[]) =>
  `<ul>${names.map((name) => `<li><span>${name}</span> <button>Delete</button></li>`).join('')}</ul>`
const table = (names: string[]) =>
  `<table><tbody>${names.map((name) => `<tr><td>${name}</td><td><button>Delete</button></td></tr>`).join('')}</tbody></table>`
const cards = (names: string[]) =>
  `<main>${names.map((name) => `<div class="card"><h3>${name}</h3><ul class="menu"><li><button>Edit</button></li><li><button>Delete</button></li></ul></div>`).join('')}</main>`

const commits = (action: CachedAction) =>
  /delete|send|pay/i.test(action.locator?.name ?? '')

async function replay(
  html: string,
  steps: CachedAction[],
  options: ReplayOptions = {},
) {
  const now = page(html)
  const outcome = await replayActions(steps, now.driver, {
    locateAttempts: 1,
    commits,
    ...options,
  })
  return { outcome, done: now.done }
}

const click = (locator: LocatorBundle): CachedAction => ({
  kind: 'click',
  locator,
})
/** The step as a version that did not store the row had it. */
const old = ({ row: _row, ...locator }: LocatorBundle) => click(locator)

const THEN = ['Alice', 'Bob', 'Newsletter', 'Dora']
const LATER = ['Zed', 'Alice', 'Bob', 'Newsletter']

describe('a step recorded in a row', () => {
  for (const [kind, html, nth] of [
    ['list', list, 2],
    ['table', table, 2],
    ['cards', cards, 5],
  ] as const) {
    describe(kind, () => {
      const step = click(page(html(THEN)).pick('button', nth))

      it('goes on when the row is where it was', async () => {
        const { outcome, done } = await replay(html(THEN), [step])
        expect(outcome.completed).toBe(true)
        expect(done).toEqual([expect.stringContaining('Newsletter')])
      })

      it('follows the row when it moved', async () => {
        const updates: CachedAction[] = []
        const { outcome, done } = await replay(html(LATER), [step], {
          onUpdate: async (_index, action) => void updates.push(action),
        })
        expect(outcome.steps[0]).toMatchObject({ status: 'hit', via: 'row' })
        expect(done).toEqual([expect.stringContaining('Newsletter')])
        expect(updates[0]?.locator?.row).toBe(step.locator?.row)
      })

      it('touches nothing when the row is gone, and says which was meant', async () => {
        const { outcome, done } = await replay(html(['Alice', 'Zed', 'Bob']), [
          step,
        ])
        expect(done).toEqual([])
        expect(outcome.stoppedAt?.reason).toBe('needs_model')
        expect(outcome.stoppedAt?.detail).toContain('Newsletter')
        expect(outcome.stoppedAt?.detail).toContain('Bob')
      })

      it('does not name a row as being in its place when none is', async () => {
        const { outcome, done } = await replay(html(['Alice', 'Bob']), [step])
        expect(done).toEqual([])
        expect(outcome.stoppedAt?.detail).toContain('place on the page has')
        expect(outcome.stoppedAt?.detail).not.toContain('Alice')
      })

      it('touches nothing when two rows have the text', async () => {
        const { outcome, done } = await replay(
          html(['Newsletter', 'Newsletter', 'Bob']),
          [step],
        )
        expect(done).toEqual([])
        expect(outcome.stoppedAt?.detail).toContain('several rows')
      })

      it('hands an old deleting step without the text to the model', async () => {
        const { outcome, done } = await replay(html(LATER), [
          old(step.locator as LocatorBundle),
        ])
        expect(done).toEqual([])
        expect(outcome.stoppedAt?.reason).toBe('needs_model')
        expect(outcome.stoppedAt?.detail).toContain('Bob')
      })
    })
  }

  it('notices another row in a list that had only one', async () => {
    const step = click(page(list(['Newsletter'])).pick('button'))
    for (const names of [['Bob'], ['Bob', 'Newsletter']]) {
      const { done } = await replay(list(names), [step])
      expect(done.join()).not.toContain('Bob')
    }
  })

  it('does not mix up long rows that begin the same', async () => {
    const long = (name: string) => `${'Offer of the week '.repeat(30)}${name}`
    const step = click(page(list([long('A'), long('B')])).pick('button', 1))
    expect(step.locator?.row?.length).toBeLessThanOrEqual(300)
    const { done } = await replay(list([long('C'), long('A')]), [step])
    expect(done).toEqual([])
  })

  it('tells clickable boxes without a name apart by their text', async () => {
    const boxes = (names: string[]) =>
      names.map((name) => `<div class="item">${name}</div>`).join('')
    const html = (names: string[]) => `<main>${boxes(names)}</main>`
    const step = click(page(html(THEN)).pick('.item', 2))
    const { done } = await replay(html(LATER), [step])
    expect(done).toEqual(['click: Newsletter'])
  })
})

describe('an old step without the text of its row', () => {
  const open = (names: string[]) =>
    `<ul>${names.map((name) => `<li><b>${name}</b> <button>Open</button></li>`).join('')}</ul><button id="del">Delete</button>`

  it('goes on as before when it is harmless', async () => {
    const { outcome, done } = await replay(open(LATER), [
      old(page(open(THEN)).pick('button', 2)),
    ])
    expect(outcome.completed).toBe(true)
    expect(done).toHaveLength(1)
  })

  it('does not take the row it finds for the one that was meant', async () => {
    const updates: CachedAction[] = []
    const { css: _css, ...locator } = page(open(THEN)).pick('button', 2)
    await replay(open(LATER), [old(locator)], {
      onUpdate: async (_index, action) => void updates.push(action),
    })
    expect(updates).toHaveLength(1)
    expect(updates[0]?.locator?.row).toBeUndefined()
  })

  it('stops when it picks what a later step deletes', async () => {
    const then = page(open(THEN))
    const { done } = await replay(open(LATER), [
      old(then.pick('button', 2)),
      click(then.pick('#del')),
    ])
    expect(done).toEqual([])
  })

  it('stops when Enter follows in the same row', async () => {
    const reply = (names: string[]) =>
      `<ul>${names.map((name) => `<li>${name} <input aria-label="Reply"></li>`).join('')}</ul>`
    const { done } = await replay(reply(LATER), [
      {
        kind: 'fill',
        locator: old(page(reply(THEN)).pick('input', 2)).locator,
        value: 'Hi',
      },
      { kind: 'press', key: 'Enter' },
    ])
    expect(done).toEqual([])
  })

  it('goes on with a deleting button that is in no row', async () => {
    const html = '<main><h1>Draft</h1><p><button>Delete</button></p></main>'
    const { outcome } = await replay(html, [old(page(html).pick('button'))])
    expect(outcome.completed).toBe(true)
  })
})

describe('what is stored of a row', () => {
  it('leaves out what is typed into fields', () => {
    const { row } = page(
      `<ul><li>Card <input type="password" value="s3cret"><textarea>4111 1111</textarea><div contenteditable="true">typed</div><button>Pay</button></li><li>Other <button>Pay</button></li></ul>`,
    ).pick('button')
    expect(row).toBe('Card Pay')
  })

  it('stores none when the element or its row has an id, or it is in no row', () => {
    const html =
      '<ul><li id="news">News <button>Delete</button></li><li>Bob <button>Delete</button><button id="bin">Bin</button></li></ul><button>Save</button>'
    const now = page(html)
    expect(now.pick('#news button').row).toBeUndefined()
    expect(now.pick('#bin').row).toBeUndefined()
    expect(now.pick('body > button').row).toBeUndefined()
    // A number may only count the rows.
    const counted = page(list(THEN).replaceAll('<li>', () => '<li id="r-1">'))
    expect(counted.pick('button', 2).row).toBe('Newsletter Delete')
  })

  it('names the row in the step', () => {
    const { pick } = page(list(THEN))
    expect(describeAction(click(pick('button', 2)))).toBe(
      'Click button "Delete" in the row "Newsletter"',
    )
  })
})

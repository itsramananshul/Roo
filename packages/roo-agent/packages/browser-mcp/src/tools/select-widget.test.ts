import { describe, expect, it } from 'bun:test'
import { actingFor, currentActor } from '@roo/browser-core/core/actor'
import type { ProtocolApi } from '@roo/cdp-protocol/protocol-api'
import { parseHTML } from 'linkedom'
import { selectRefusal } from './act'
import { type ShownChoice, shownNote } from './select-match'
import {
  checkSelectValue,
  matchOption,
  resolveChoice,
  type SelectChoice,
  selectInControl,
} from './select-widget'

const COUNTRIES: SelectChoice[] = [
  { label: 'Canada', value: 'ca' },
  { label: 'United States', value: 'us' },
  { label: 'United Kingdom', value: 'gb' },
  { label: 'North Korea', value: 'kp', disabled: true },
]

describe('matchOption', () => {
  it('matches an exact value or label first', () => {
    expect(matchOption(COUNTRIES, 'us')).toEqual({ kind: 'match', index: 1 })
    expect(matchOption(COUNTRIES, 'Canada')).toEqual({
      kind: 'match',
      index: 0,
    })
  })

  it('prefers an exact label over another option hidden value', () => {
    const qty = ['1', '2', '3', '4'].map((label, i) => ({
      label,
      value: String(i),
    }))
    expect(matchOption(qty, '1')).toEqual({ kind: 'match', index: 0 })
    expect(matchOption(qty, '2')).toEqual({ kind: 'match', index: 1 })
    expect(matchOption(qty, '3')).toEqual({ kind: 'match', index: 2 })
  })

  it('then a label that differs only in case or spacing', () => {
    expect(matchOption(COUNTRIES, '  united   kingdom ')).toEqual({
      kind: 'match',
      index: 2,
    })
  })

  it('then a unique partial label', () => {
    expect(matchOption(COUNTRIES, 'States')).toEqual({
      kind: 'match',
      index: 1,
    })
  })

  it('does not take a label that only holds the text inside a word', () => {
    for (const [value, ...labels] of [
      ['Oman', 'Canada', 'Romania'],
      ['US', 'Australia', 'Canada', 'United States'],
      ['Male', 'Female', 'Man', 'Other'],
      ['Kansas', 'Alaska', 'Arkansas'],
      ['5', '10', '15', '1.5 kg', '2,500'],
      ['José', 'Joséphine'],
    ] as [string, ...string[]][]) {
      const options = labels.map((label) => ({ label }))
      expect(matchOption(options, value)).toEqual({ kind: 'none' })
    }
  })

  it('takes whole words and numbers next to other text', () => {
    for (const [value, label] of [
      ['5', 'Pack of 5'],
      ['5', '5, 10 or 15 days'],
      ['C++', 'C++ (GCC)'],
      ['Tokyo', '東京 (Tokyo)'],
    ] as [string, string][]) {
      expect(matchOption([{ label: 'Other' }, { label }], value)).toEqual({
        kind: 'match',
        index: 1,
      })
    }
  })

  it('reports several partial matches as ambiguous', () => {
    expect(matchOption(COUNTRIES, 'United')).toEqual({
      kind: 'ambiguous',
      indexes: [1, 2],
    })
  })

  it('reports same labels with different values or groups as ambiguous', () => {
    const sizes: SelectChoice[] = [
      { label: 'Small', value: 'ms', group: 'Men' },
      { label: 'Small', value: 'ws', group: 'Women' },
    ]
    expect(matchOption(sizes, 'Small')).toEqual({
      kind: 'ambiguous',
      indexes: [0, 1],
    })
    expect(resolveChoice(sizes, 'Small')).toMatchObject({
      ok: false,
      code: 'ambiguous',
      matches: ['Small (Men, value "ms")', 'Small (Women, value "ws")'],
    })
  })

  it('skips hidden options and takes an enabled one with the same label', () => {
    const hidden: SelectChoice[] = [
      { label: 'Other', value: 'a', hidden: true, disabled: true },
      { label: 'Other', value: 'b' },
    ]
    expect(matchOption(hidden, 'Other')).toEqual({ kind: 'match', index: 1 })
    expect(resolveChoice(hidden, 'Other')).toEqual({ index: 1 })
    const disabledFirst: SelectChoice[] = [
      { label: 'Other', value: 'a', disabled: true },
      { label: 'Other', value: 'b' },
    ]
    expect(matchOption(disabledFirst, 'Other')).toEqual({
      kind: 'match',
      index: 1,
    })
  })

  it('treats a repeated identical label as one choice', () => {
    expect(
      matchOption(
        [{ label: 'Red' }, { label: 'Red' }, { label: 'Blue' }],
        'red',
      ),
    ).toEqual({ kind: 'match', index: 0 })
  })
})

describe('typed refusals', () => {
  it('option_not_found lists what is available', () => {
    const outcome = resolveChoice(COUNTRIES, 'Mexico')
    expect(outcome).toMatchObject({
      ok: false,
      code: 'option_not_found',
      options: ['Canada', 'United States', 'United Kingdom', 'North Korea'],
    })
  })

  it('ambiguous lists the matches', () => {
    expect(resolveChoice(COUNTRIES, 'United')).toMatchObject({
      ok: false,
      code: 'ambiguous',
      matches: ['United States', 'United Kingdom'],
    })
  })

  it('not_editable for a disabled option', () => {
    expect(resolveChoice(COUNTRIES, 'North Korea')).toMatchObject({
      ok: false,
      code: 'not_editable',
    })
  })

  it('malformed_value for an empty or multi-line value', () => {
    expect(checkSelectValue('   ')).toMatchObject({ code: 'malformed_value' })
    expect(checkSelectValue('a\nb')).toMatchObject({ code: 'malformed_value' })
    expect(checkSelectValue('Canada')).toBeNull()
  })

  it('says when the listed options are only the first of many', () => {
    const many = Array.from({ length: 120 }, (_, i) => ({
      label: `Item ${String(i + 1).padStart(3, '0')}`,
    }))
    const outcome = resolveChoice(many, 'Item 200')
    expect(outcome).toMatchObject({
      ok: false,
      code: 'option_not_found',
      optionsTotal: 120,
    })
    if (!('ok' in outcome) || outcome.ok) throw new Error('expected a refusal')
    const result = selectRefusal(outcome)
    const text = (result.content[0] as { text: string }).text
    expect(text).toContain('"Item 050"')
    expect(text).not.toContain('"Item 051"')
    expect(text).toContain('first 50 of 120')
    expect(result.structuredContent).toMatchObject({
      code: 'option_not_found',
      optionsTotal: 120,
    })
  })

  it('renders as an error result with the code first and in structured content', () => {
    const outcome = resolveChoice(COUNTRIES, 'Mexico')
    if (!('ok' in outcome) || outcome.ok) throw new Error('expected a refusal')
    const result = selectRefusal(outcome)
    expect(result.isError).toBe(true)
    const text = (result.content[0] as { text: string }).text
    expect(text.startsWith('option_not_found:')).toBe(true)
    expect(text).toContain('"United Kingdom"')
    expect(result.structuredContent).toMatchObject({
      code: 'option_not_found',
      options: expect.arrayContaining(['Canada']),
    })
  })
})

const NOT_TAKEN = 'the page did not take it'

/**
 * A page whose control sits at `#c`. `choose` is what the page does with the
 * option that gets clicked; `hold` keeps every later read waiting, like a
 * choice that opens a page on a slow server.
 */
function fakePage(
  html: string,
  choose: (document: Document) => void = () => {},
  hold = false,
  options = ['Alpha', 'Beta', 'Gamma'],
) {
  const { document } = parseHTML(`<html><body>${html}</body></html>`)
  const control = document.getElementById('c') as HTMLElement
  let chosen = false
  let mice = 0
  // linkedom has no innerText.
  for (const element of document.querySelectorAll('*')) {
    Object.defineProperty(element, 'innerText', {
      get: () => element.textContent,
    })
    const size = element.classList.contains('tiny') ? 0 : 20
    Object.defineProperty(element, 'getBoundingClientRect', {
      value: () => ({ x: 0, y: 0, width: size, height: size }),
    })
    // It has no readOnly either.
    Object.defineProperty(element, 'readOnly', {
      get: () => element.hasAttribute('readonly'),
    })
  }
  const nodes = [
    { nodeId: '1', role: { value: 'combobox' }, backendDOMNodeId: 1 },
    ...options.map((name, i) => ({
      nodeId: String(i + 2),
      role: { value: 'option' },
      name: { value: name },
      backendDOMNodeId: i + 2,
    })),
  ]
  const session = {
    DOM: {
      resolveNode: async ({ backendNodeId }: { backendNodeId: number }) => ({
        object: { objectId: String(backendNodeId) },
      }),
      scrollIntoViewIfNeeded: async () => {},
      focus: async () => {},
      getContentQuads: async () => ({ quads: [] }),
      getBoxModel: async () => {
        throw new Error('no box')
      },
    },
    Input: { dispatchMouseEvent: async () => mice++ },
    Accessibility: {
      getPartialAXTree: async () => ({ nodes: nodes.slice(0, 1) }),
      getFullAXTree: async () => ({
        nodes: [
          { nodeId: '0', childIds: nodes.map((node) => node.nodeId) },
          ...nodes,
        ],
      }),
    },
    Runtime: {
      evaluate: async () => ({ result: {} }),
      callFunctionOn: async (call: {
        functionDeclaration: string
        objectId: string
        arguments?: { value: unknown }[]
      }) => {
        if (call.objectId !== '1') {
          if (!call.functionDeclaration.includes('this.click()')) {
            return { result: {} }
          }
          chosen = true
          choose(document)
          return { result: {} }
        }
        if (hold && chosen) return new Promise(() => {})
        const fn = new Function(
          'getComputedStyle',
          `return (${call.functionDeclaration})`,
        )(() => ({ overflow: 'visible' }))
        const args = (call.arguments ?? []).map((a) => a.value)
        return { result: { value: fn.apply(control, args) } }
      },
    },
  } as unknown as ProtocolApi
  const pressed: string[] = []
  const outcome = (value: string) =>
    selectInControl(
      session,
      { press: async (key) => void pressed.push(key) },
      1,
      value,
    )
  const select = async (value: string) => {
    const result = await outcome(value)
    if (!result.ok) throw new Error(result.message)
    return result.note
  }
  return { select, outcome, pressed, mice: () => mice }
}

/** The shape of react-select and MUI Autocomplete: the choice is beside the input. */
const beside = (inner: string, value = '') =>
  `<div><p>Pick one</p><div class="control"><div class="value"><div>${inner}</div><div><input id="c" role="combobox" aria-expanded="true" value="${value}"></div></div></div></div>`

describe('what the control shows after a choice', () => {
  it('counts the choice shown beside an empty input', async () => {
    const page = fakePage(beside('Select...'), (document) => {
      const shown = document.querySelector('.value > div') as Element
      shown.textContent = 'Beta'
    })
    expect(await page.select('Beta')).toBe(
      'Chose "Beta"; beside its input the control now shows "Beta".',
    )
  })

  it('counts a chip beside an input that keeps the search text', async () => {
    const page = fakePage(beside('<i>Alpha</i> ', 'be'), (document) => {
      const chips = document.querySelector('.value > div') as Element
      chips.innerHTML = '<i>Alpha</i> <i>Beta</i>'
    })
    expect(await page.select('Beta')).toContain('now shows "Alpha Beta"')
  })

  it('says nothing about an empty input without the choice beside it', async () => {
    expect(await fakePage(beside('Select...')).select('Beta')).toBeUndefined()
    const labelled = `<div><label for="c">Beta plan</label><input id="c" role="combobox" aria-expanded="true"></div>`
    expect(await fakePage(labelled).select('Beta')).toBeUndefined()
  })

  it('quotes a control that shows the choice, and flags one that kept the old', async () => {
    const button = '<button id="c" aria-expanded="true">Alpha</button>'
    const show = (text: string) => (document: Document) => {
      const control = document.getElementById('c') as Element
      control.textContent = text
    }
    const taken = await fakePage(button, show('Beta')).select('Beta')
    expect(taken).toBe('Chose "Beta"; the control now shows "Beta".')
    const count = await fakePage(button, show('2 selected')).select('Beta')
    expect(count).toBe('Chose "Beta"; the control now shows "2 selected".')
    const ignored = await fakePage(button).select('Beta')
    expect(ignored).toContain('now shows "Alpha"')
    expect(ignored).toContain(NOT_TAKEN)
  })

  it('waits for a page that applies the choice later', async () => {
    const button = '<button id="c" aria-expanded="true">Alpha</button>'
    const later =
      (...steps: [number, string][]) =>
      (document: Document) => {
        const control = document.getElementById('c') as Element
        for (const [ms, text] of steps) {
          setTimeout(() => {
            control.textContent = text
          }, ms)
        }
      }
    const slow = await fakePage(button, later([300, 'Beta'])).select('Beta')
    expect(slow).toBe('Chose "Beta"; the control now shows "Beta".')
    // The choice made before this one arrives first.
    const both = later([20, 'Beta'], [400, 'Gamma'])
    expect(await fakePage(button, both).select('Gamma')).toBe(
      'Chose "Gamma"; the control now shows "Gamma".',
    )
  })

  it('flags a control that changed to another option', async () => {
    const button = '<button id="c" aria-expanded="true">Alpha</button>'
    const page = fakePage(button, (document) => {
      const control = document.getElementById('c') as Element
      control.textContent = 'Beta'
    })
    const note = await page.select('Gamma')
    expect(note).toContain('now shows "Beta"')
    expect(note).toContain(NOT_TAKEN)
  })

  it('does not wait for the server when the choice opens another page', async () => {
    const button = '<button id="c" aria-expanded="true">Go to</button>'
    const started = performance.now()
    const page = fakePage(button, () => {}, true)
    expect(await page.select('Beta')).toBeUndefined()
    expect(performance.now() - started).toBeLessThan(3_000)
  })
})

describe('a control inside a same-site frame', () => {
  function framePage(html: string, controlSelector: string) {
    const { document } = parseHTML(`<html><body>${html}</body></html>`)
    const ids = new Map<Element, number>()
    const elements: Element[] = []
    const idOf = (element: Element) => {
      if (!ids.has(element)) ids.set(element, elements.push(element))
      return ids.get(element) as number
    }
    const axNodes = (element: Element): object[] => {
      const role =
        element.getAttribute('role') ??
        { select: 'combobox', option: 'option' }[element.localName] ??
        'generic'
      return [
        {
          nodeId: String(idOf(element)),
          backendDOMNodeId: idOf(element),
          role: { value: role },
          name: { value: element.textContent },
          childIds: [...element.children].map((child) => String(idOf(child))),
        },
        ...[...element.children].flatMap(axNodes),
      ]
    }
    const control = document.querySelector(controlSelector) as Element
    const clicked: string[] = []
    const click = (element: Element) => {
      clicked.push(element.textContent)
      if (element.parentElement?.id === 'list')
        control.textContent = element.textContent
    }
    const session = {
      DOM: {
        resolveNode: async (node: { backendNodeId: number }) => ({
          object: { objectId: String(node.backendNodeId) },
        }),
        describeNode: async ({ objectId }: { objectId: string }) => ({
          node: {
            backendNodeId:
              objectId === 'list'
                ? idOf(document.getElementById('list') as Element)
                : Number(objectId),
          },
        }),
        scrollIntoViewIfNeeded: async () => {},
        getContentQuads: async (node: { backendNodeId: number }) => {
          const y = node.backendNodeId * 10
          return { quads: [[0, y, 50, y, 50, y + 10, 0, y + 10]] }
        },
      },
      Input: {
        dispatchMouseEvent: async (event: { type: string; y: number }) => {
          if (event.type !== 'mouseReleased') return
          const row = Math.floor(event.y / 10)
          const hit = elements[row - 1]
          if (hit) click(hit)
        },
      },
      Accessibility: {
        getPartialAXTree: async () => ({ nodes: axNodes(control).slice(0, 1) }),
        getFullAXTree: async (params: { frameId?: string } = {}) => ({
          nodes:
            params.frameId === 'frame-1'
              ? axNodes(document.body)
              : [{ nodeId: '0', role: { value: 'RootWebArea' } }],
        }),
      },
      Runtime: {
        evaluate: async () => ({ result: {} }),
        releaseObject: async () => {},
        callFunctionOn: async (call: {
          functionDeclaration: string
          objectId: string
          arguments?: { value: unknown }[]
        }) => {
          if (call.functionDeclaration.includes('ownerDocument')) {
            const found = control.ownerDocument.getElementById(
              String(call.arguments?.[0]?.value),
            )
            return { result: found ? { objectId: 'list' } : {} }
          }
          const element = elements[Number(call.objectId) - 1] as Element
          Object.assign(element, {
            getBoundingClientRect: () => ({
              left: 0,
              top: 0,
              width: 50,
              height: 10,
            }),
            querySelectorAll: () => [],
          })
          const fn = new Function(
            'CSS',
            'getComputedStyle',
            'requestAnimationFrame',
            `return (${call.functionDeclaration})`,
          )(
            { escape: (id: string) => id },
            () => ({ overflow: 'visible' }),
            (next: () => void) => setTimeout(next, 16),
          )
          const args = (call.arguments ?? []).map((a) => a.value)
          return { result: { value: await fn.apply(element, args) } }
        },
      },
    } as unknown as ProtocolApi
    const press = async () => {}
    return {
      clicked,
      select: (value: string) =>
        selectInControl(session, { press }, idOf(control), value, {
          frameId: 'frame-1',
        }),
    }
  }

  it('reads a listbox and its options from the frame', async () => {
    const page = framePage(
      '<div id="box" role="listbox"><p role="option">Open</p><p role="option">Closed</p></div>',
      '#box',
    )
    expect(await page.select('Closed')).toMatchObject({
      ok: true,
      selected: 'Closed',
    })
    expect(page.clicked).toEqual(['Closed'])
  })

  it('finds the list a combobox names in the frame document', async () => {
    const page = framePage(
      '<button id="c" role="combobox" aria-expanded="true" aria-controls="list">Open</button><div id="list" role="listbox"><p role="option">Open</p><p role="option">Closed</p></div>',
      '#c',
    )
    expect(await page.select('Closed')).toMatchObject({
      ok: true,
      selected: 'Closed',
    })
    expect(page.clicked).toEqual(['Closed'])
  })
})

describe('a control with no options yet', () => {
  it('does not press Escape when no list opened around it', async () => {
    const page = fakePage(
      '<button id="c" role="combobox" aria-expanded="false">Pick</button>',
      () => {},
      false,
      [],
    )
    const outcome = await page.outcome('Anna')
    expect(outcome).toMatchObject({ ok: false, code: 'option_not_found' })
    expect(page.pressed).not.toContain('Escape')
  })

  it('presses Escape for an opened control that has no aria-expanded', async () => {
    const page = fakePage(
      '<button id="c" role="combobox">Pick</button>',
      () => {},
      false,
      [],
    )
    const outcome = await page.outcome('Anna')
    expect(outcome).toMatchObject({ ok: false, code: 'option_not_found' })
    expect(page.pressed).toContain('Escape')
  })
})

describe('a read-only input that opens a list', () => {
  const input = (attributes: string) =>
    `<div><input id="c" ${attributes}></div>`
  const page = (attributes: string, options?: string[]) => {
    let choices = 0
    const made = fakePage(input(attributes), () => choices++, false, options)
    return { ...made, choices: () => choices }
  }

  it('is a dropdown nobody can type in, not a locked one', async () => {
    for (const mark of ['readonly', 'aria-readonly="true"']) {
      const open = page(`role="combobox" ${mark} aria-expanded="true"`)
      expect(await open.outcome('Beta')).toMatchObject({
        ok: true,
        selected: 'Beta',
      })
      expect(open.choices()).toBe(1)
    }
  })

  it('opens with a key when the input has no size to click', async () => {
    const tiny = page('role="combobox" aria-readonly="true" class="tiny"', [])
    await tiny.outcome('Beta')
    expect(tiny.pressed).toEqual(['ArrowDown'])
    expect(tiny.mice()).toBe(0)
  })

  it('is locked without the combobox role or without a list', async () => {
    for (const locked of [
      page('readonly'),
      page('aria-readonly="true"'),
      page('role="combobox" readonly', []),
    ]) {
      expect(await locked.outcome('Beta')).toMatchObject({
        ok: false,
        code: 'not_editable',
      })
      expect(locked.pressed).toEqual([])
    }
  })
})

describe('whose options they are', () => {
  /**
   * A page with other lists on it and a `#c` button whose own list (`#own`)
   * joins the page `delay` ms after a click, or is there already.
   */
  function pageWithLists(
    others: string,
    options: {
      delay?: number
      open?: boolean
      controls?: boolean
      /** How long the new list slides down before it is in place. */
      slide?: number
    },
  ) {
    const own =
      '<div role="listbox" id="own"><p role="option">Open</p><p role="option">Closed</p><p role="option">Other</p></div>'
    const { document } = parseHTML(
      `<html><body>${others}<button id="c" role="combobox" aria-expanded="${options.open === true}" ${options.controls ? 'aria-controls="own"' : ''}>pick</button>${options.open ? own : ''}</body></html>`,
    )
    const ids = new Map<Element, number>()
    const elements: Element[] = []
    const idOf = (element: Element) => {
      if (!ids.has(element)) ids.set(element, elements.push(element))
      return ids.get(element) as number
    }
    const axNodes = (element: Element): object[] => {
      const role =
        element.getAttribute('role') ??
        { select: 'combobox', option: 'option' }[element.localName] ??
        'generic'
      return [
        {
          nodeId: String(idOf(element)),
          backendDOMNodeId: idOf(element),
          role: { value: role },
          name: { value: element.textContent },
          childIds: [...element.children].map((child) => String(idOf(child))),
        },
        ...[...element.children].flatMap(axNodes),
      ]
    }
    let shownAt = 0
    /** How far above its place the list still is. */
    const above = () => {
      const slide = options.slide ?? 0
      const left = shownAt + slide - performance.now()
      return shownAt && left > 0 ? Math.round((left / slide) * 300) : 0
    }
    const clicked: string[] = []
    const click = (element: Element) => {
      if (element.id !== 'c') {
        const list = element.closest('[role=listbox],select')
        clicked.push(`${list?.id}: ${element.textContent}`)
        if (list?.id === 'own') control.textContent = element.textContent
        return
      }
      setTimeout(() => {
        shownAt = performance.now()
        document.body.insertAdjacentHTML('beforeend', own)
      }, options.delay ?? 0)
    }
    const control = document.getElementById('c') as Element
    const session = {
      DOM: {
        resolveNode: async (node: { backendNodeId: number }) => ({
          object: { objectId: String(node.backendNodeId) },
        }),
        describeNode: async ({ objectId }: { objectId: string }) => ({
          node: { backendNodeId: Number(objectId) },
        }),
        scrollIntoViewIfNeeded: async () => {},
        // Every element is a row of its own, 10 high.
        getContentQuads: async (node: { backendNodeId: number }) => {
          const y = node.backendNodeId * 10 - above()
          return { quads: [[0, y, 50, y, 50, y + 10, 0, y + 10]] }
        },
      },
      Input: {
        dispatchMouseEvent: async (event: { type: string; y: number }) => {
          if (event.type !== 'mouseReleased') return
          await Bun.sleep(options.slide ? 30 : 0)
          const row = Math.floor((event.y + above()) / 10)
          const hit = elements[row - 1]
          if (hit) click(hit)
        },
      },
      Accessibility: {
        getPartialAXTree: async () => ({ nodes: axNodes(control) }),
        getFullAXTree: async () => ({ nodes: axNodes(document.body) }),
      },
      Runtime: {
        evaluate: async () => {
          const list = document.getElementById('own')
          return { result: list ? { objectId: String(idOf(list)) } : {} }
        },
        releaseObject: async () => {},
        callFunctionOn: async (call: {
          functionDeclaration: string
          objectId: string
          arguments: { value: unknown }[]
        }) => {
          const element = elements[Number(call.objectId) - 1] as Element
          Object.assign(element, {
            getBoundingClientRect: () => ({
              top: -above(),
              width: 50,
              height: 10,
            }),
          })
          // linkedom has neither CSS.escape nor frames.
          const fn = new Function(
            'CSS',
            'getComputedStyle',
            'requestAnimationFrame',
            `return (${call.functionDeclaration})`,
          )(
            { escape: (id: string) => id },
            () => ({ overflow: 'visible' }),
            (next: () => void) => setTimeout(next, 16),
          )
          const args = call.arguments.map((a) => a.value)
          return { result: { value: await fn.apply(element, args) } }
        },
      },
    } as unknown as ProtocolApi
    const press = async () => {}
    return {
      clicked,
      select: (value: string) =>
        selectInControl(session, { press }, idOf(control), value),
    }
  }

  const FILTER =
    '<div role="listbox" id="filter"><p role="option">Open</p><p role="option">Other</p></div>'
  const COUNTRY =
    '<select id="country"><option>France</option><option>Other</option></select>'

  it('waits for the list the control names', async () => {
    for (const others of [FILTER, COUNTRY]) {
      for (const value of ['Other', 'Closed']) {
        const page = pageWithLists(others, { controls: true, delay: 150 })
        expect(await page.select(value)).toMatchObject({ ok: true })
        expect(page.clicked).toEqual([`own: ${value}`])
      }
    }
  })

  it('clicks the option once its list has stopped moving', async () => {
    const page = pageWithLists('', { slide: 300 })
    expect(await page.select('Closed')).toMatchObject({ ok: true })
    expect(page.clicked).toEqual(['own: Closed'])
  })

  it('leaves out other controls when the list is open already', async () => {
    const page = pageWithLists(
      `${COUNTRY}<button aria-controls="filter"></button>${FILTER}`,
      { open: true },
    )
    expect(await page.select('Other')).toMatchObject({ ok: true })
    expect(page.clicked).toEqual(['own: Other'])
  })

  it('clicks nothing when two open lists could be its own', async () => {
    const page = pageWithLists(FILTER, { open: true })
    expect(await page.select('Other')).toMatchObject({
      ok: false,
      code: 'ambiguous',
    })
    expect(page.clicked).toEqual([])
  })
})

describe('a dropdown list kept in the page and faded in', () => {
  /** `scrolledOnly`: another list, always shown, that starts off screen. */
  function hiddenOptionsPage(scrolledOnly = false) {
    const { document } = parseHTML(
      '<html><body><button id="c" role="combobox" aria-expanded="false">pick</button><div id="list" role="listbox"><p role="option">Alpha</p><p role="option">Beta</p><p role="option">Gamma</p></div></body></html>',
    )
    let visible = false
    const elements = [...document.querySelectorAll('button,p,div')]
    const idOf = new Map(elements.map((element, index) => [element, index + 1]))
    const optionOf = (x: number, y: number) =>
      visible
        ? elements.find((element) => {
            if (element.getAttribute('role') !== 'option') return false
            const row = Math.floor(element.getBoundingClientRect().top / 10)
            return x >= 0 && x < 50 && Math.floor(y / 10) === row
          })
        : undefined
    for (const element of elements) {
      const id = idOf.get(element) as number
      Object.defineProperty(element, 'innerText', {
        get: () => element.textContent,
      })
      Object.defineProperty(element, 'readOnly', {
        get: () => element.hasAttribute('readonly'),
      })
      Object.defineProperty(element, 'getBoundingClientRect', {
        value: () => ({ left: 0, top: id * 10, width: 50, height: 10 }),
      })
    }
    Object.defineProperty(document, 'elementFromPoint', {
      value: (x: number, y: number) => optionOf(x, y) ?? document.body,
    })
    const axNodes = (element: Element): object[] => {
      const id = idOf.get(element) as number
      const role =
        element.getAttribute('role') ??
        { select: 'combobox', option: 'option' }[
          element.localName as 'select' | 'option'
        ] ??
        'generic'
      return [
        {
          nodeId: String(id),
          backendDOMNodeId: id,
          role: { value: role },
          name: { value: element.textContent },
          childIds: [...element.children].map((child) =>
            String(idOf.get(child)),
          ),
        },
        ...[...element.children].flatMap(axNodes),
      ]
    }
    const nodes = axNodes(document.body)
    const control = document.getElementById('c') as Element
    const session = {
      DOM: {
        resolveNode: async (node: { backendNodeId: number }) => ({
          object: { objectId: String(node.backendNodeId) },
        }),
        describeNode: async ({ objectId }: { objectId: string }) => ({
          node: { backendNodeId: Number(objectId) },
        }),
        scrollIntoViewIfNeeded: async () => {
          if (scrolledOnly) visible = true
        },
        getContentQuads: async (node: { backendNodeId: number }) => {
          const y = node.backendNodeId * 10
          return { quads: [[0, y, 50, y, 50, y + 10, 0, y + 10]] }
        },
      },
      Input: {
        dispatchMouseEvent: async (event: {
          type: string
          x: number
          y: number
        }) => {
          if (event.type !== 'mouseReleased') return
          const hit = optionOf(event.x, event.y)
          if (!hit) {
            if (event.y >= 10 && event.y < 20) visible = true
            return
          }
          clicked.push(hit.textContent ?? '')
          control.textContent = hit.textContent
          visible = false
        },
      },
      Accessibility: {
        getPartialAXTree: async () => ({ nodes: axNodes(control).slice(0, 1) }),
        getFullAXTree: async () => ({
          nodes: [
            {
              nodeId: '0',
              childIds: nodes.map((n) => (n as { nodeId: string }).nodeId),
            },
            ...nodes,
          ],
        }),
      },
      Runtime: {
        evaluate: async () => ({ result: {} }),
        releaseObject: async () => {},
        callFunctionOn: async (call: {
          functionDeclaration: string
          objectId: string
          arguments?: { value: unknown }[]
        }) => {
          const element = elements[Number(call.objectId) - 1] as Element
          const fn = new Function(
            'CSS',
            'getComputedStyle',
            'requestAnimationFrame',
            `return (${call.functionDeclaration})`,
          )(
            { escape: (id: string) => id },
            () => ({ overflow: 'visible' }),
            (next: () => void) => setTimeout(next, 16),
          )
          const args = (call.arguments ?? []).map((a) => a.value)
          return { result: { value: await fn.apply(element, args) } }
        },
      },
    } as unknown as ProtocolApi
    const clicked: string[] = []
    const outcome = selectInControl(
      session,
      { press: async () => {} },
      1,
      'Beta',
    )
    return outcome.then((result) => ({ result, clicked }))
  }

  it('finds the options that became visible after the click', async () => {
    expect((await hiddenOptionsPage()).result).toMatchObject({
      ok: true,
      selected: 'Beta',
      via: 'widget',
    })
  })

  it('leaves another list alone that only scrolled into view', async () => {
    const { result, clicked } = await hiddenOptionsPage(true)
    expect(result).toMatchObject({ ok: false, code: 'option_not_found' })
    expect(clicked).toEqual([])
  })
})

describe('a native select read back', () => {
  const native = (...labels: string[]): ShownChoice => ({ labels })

  it('compares the whole label', () => {
    expect(shownNote('Male', undefined, native('Male'))).not.toContain(
      NOT_TAKEN,
    )
    for (const [chosen, shows] of [
      ['Male', 'Female'],
      ['1', '10'],
      ['York', 'New York'],
      ['Beta', ''],
    ]) {
      const note = shownNote(chosen, undefined, native(shows))
      expect(note).toContain(`now shows "${shows}"`)
      expect(note).toContain(NOT_TAKEN)
    }
  })

  it('reads the page after its change event', async () => {
    const options = ['Female', 'Male'].map((label) => ({ label, value: label }))
    const run = async (reverts: boolean) => {
      const element = {
        localName: 'select',
        isConnected: true,
        getAttribute: () => null,
        options,
        selectedIndex: 0,
        get selectedOptions() {
          return [options[this.selectedIndex]]
        },
        dispatchEvent() {
          if (reverts) this.selectedIndex = 0
        },
      }
      const session = {
        DOM: { resolveNode: async () => ({ object: { objectId: 's' } }) },
        Runtime: {
          callFunctionOn: async (call: {
            functionDeclaration: string
            arguments: { value: unknown }[]
          }) => {
            const fn = new Function(`return (${call.functionDeclaration})`)()
            const args = call.arguments.map((a) => a.value)
            return { result: { value: fn.apply(element, args) } }
          },
        },
      } as unknown as ProtocolApi
      const press = async () => {}
      const outcome = await selectInControl(session, { press }, 1, 'Male')
      return outcome.ok ? outcome.note : outcome.message
    }
    expect(await run(false)).toBe('Chose "Male"; the control now shows "Male".')
    expect(await run(true)).toContain(NOT_TAKEN)
  })
})

describe('a native select with hidden, grouped and repeated options', () => {
  it('reads their hidden state and group from the page', async () => {
    const men = { localName: 'optgroup', label: 'Men' }
    const women = { localName: 'optgroup', label: 'Women' }
    const hiddenSelect = { localName: 'select', hidden: true }
    const options = [
      { label: 'Other', value: 'a', hidden: true, disabled: true },
      { label: 'Other', value: 'b' },
      { label: 'Small', value: 'ms', parentNode: men },
      { label: 'Small', value: 'ws', parentNode: women },
      { label: 'Visible', value: 'c', parentNode: hiddenSelect },
    ]
    const element = {
      localName: 'select',
      isConnected: true,
      getAttribute: () => null,
      options,
      selectedIndex: -1,
      get selectedOptions() {
        return [options[this.selectedIndex]].filter(Boolean)
      },
      dispatchEvent() {},
    }
    const session = {
      DOM: { resolveNode: async () => ({ object: { objectId: 's' } }) },
      Runtime: {
        callFunctionOn: async (call: {
          functionDeclaration: string
          arguments: { value: unknown }[]
        }) => {
          const fn = new Function(`return (${call.functionDeclaration})`)()
          const args = call.arguments.map((a) => a.value)
          return { result: { value: fn.apply(element, args) } }
        },
      },
    } as unknown as ProtocolApi
    const press = async () => {}
    const other = await selectInControl(session, { press }, 1, 'Other')
    expect(other).toMatchObject({ ok: true, selected: 'Other', via: 'native' })
    expect(element.selectedIndex).toBe(1)
    expect(await selectInControl(session, { press }, 1, 'Small')).toMatchObject(
      {
        ok: false,
        code: 'ambiguous',
      },
    )
    expect(element.selectedIndex).toBe(1)
    expect(
      await selectInControl(session, { press }, 1, 'Visible'),
    ).toMatchObject({
      ok: true,
      selected: 'Visible',
    })
    expect(element.selectedIndex).toBe(4)
  })
})

describe('a native select that takes several choices', () => {
  it('adds the option and keeps the ones already chosen', async () => {
    const options = ['Red', 'Green', 'Blue'].map((label) => ({
      label,
      value: label,
      selected: label !== 'Blue',
    }))
    const element = {
      localName: 'select',
      isConnected: true,
      multiple: true,
      getAttribute: () => null,
      options,
      get selectedOptions() {
        return options.filter((option) => option.selected)
      },
      set selectedIndex(index: number) {
        for (const [i, option] of options.entries()) {
          option.selected = i === index
        }
      },
      byAgent: false,
      dispatchEvent() {
        this.byAgent = currentActor()?.acting === true
      },
    }
    const session = {
      DOM: { resolveNode: async () => ({ object: { objectId: 's' } }) },
      Runtime: {
        callFunctionOn: async (call: {
          functionDeclaration: string
          arguments: { value: unknown }[]
        }) => {
          const fn = new Function(`return (${call.functionDeclaration})`)()
          const args = call.arguments.map((a) => a.value)
          return { result: { value: fn.apply(element, args) } }
        },
      },
    } as unknown as ProtocolApi
    const press = async () => {}
    const outcome = await actingFor({ id: 'agent', acting: false }, () =>
      selectInControl(session, { press }, 1, 'Blue'),
    )
    expect(outcome).toMatchObject({ ok: true, selected: 'Blue' })
    expect(element.byAgent).toBe(true)
    expect(element.selectedOptions.map((option) => option.label)).toEqual([
      'Red',
      'Green',
      'Blue',
    ])
  })
})

describe('a list that shows only some of its options', () => {
  function partialPage(shape: {
    scrollable: boolean
    setsize: number
    count: number
  }) {
    const nodes = [
      {
        nodeId: '1',
        backendDOMNodeId: 1,
        role: { value: 'listbox' },
        childIds: ['2', '3'],
      },
      {
        nodeId: '2',
        backendDOMNodeId: 2,
        role: { value: 'option' },
        name: { value: 'Alabama' },
      },
      {
        nodeId: '3',
        backendDOMNodeId: 3,
        role: { value: 'option' },
        name: { value: 'Georgia' },
      },
    ]
    const session = {
      DOM: {
        resolveNode: async (node: { backendNodeId: number }) => ({
          object: { objectId: String(node.backendNodeId) },
        }),
      },
      Accessibility: {
        getPartialAXTree: async () => ({ nodes: nodes.slice(0, 1) }),
        getFullAXTree: async () => ({ nodes }),
      },
      Runtime: {
        callFunctionOn: async (call: { functionDeclaration: string }) => {
          if (call.functionDeclaration.includes('scrollHeight')) {
            return { result: { value: shape } }
          }
          return {
            result: {
              value: {
                tag: 'div',
                role: 'listbox',
                expanded: null,
                controls: '',
              },
            },
          }
        },
      },
    } as unknown as ProtocolApi
    return selectInControl(session, { press: async () => {} }, 1, 'Iowa')
  }

  it('says more options may appear after scrolling or typing', async () => {
    for (const shape of [
      { scrollable: true, setsize: 0, count: 2 },
      { scrollable: false, setsize: 19, count: 2 },
    ]) {
      const outcome = await partialPage(shape)
      expect(outcome).toMatchObject({ ok: false, code: 'option_not_found' })
      if (outcome.ok) throw new Error('expected a refusal')
      expect(outcome.message).toMatch(/scroll/i)
      expect(outcome.message).toMatch(/type/i)
    }
  })

  it('does not say so when the list is complete', async () => {
    const outcome = await partialPage({
      scrollable: false,
      setsize: 0,
      count: 2,
    })
    expect(outcome).toMatchObject({ ok: false, code: 'option_not_found' })
    if (outcome.ok) throw new Error('expected a refusal')
    expect(outcome.message).not.toMatch(/scroll/i)
  })
})

describe('a custom list that takes several choices', () => {
  function listPage(multi: boolean) {
    const clicked: number[] = []
    const flag = (name: string, value: boolean) => ({ name, value: { value } })
    const nodes = [
      {
        nodeId: '1',
        backendDOMNodeId: 1,
        role: { value: 'listbox' },
        properties: [flag('multiselectable', multi)],
        childIds: ['2', '3'],
      },
      ...['Red', 'Green'].map((name, i) => ({
        nodeId: String(i + 2),
        backendDOMNodeId: i + 2,
        role: { value: 'option' },
        name: { value: name },
        properties: [flag('selected', name === 'Red')],
      })),
    ]
    const session = {
      DOM: {
        resolveNode: async (node: { backendNodeId: number }) => ({
          object: { objectId: String(node.backendNodeId) },
        }),
        scrollIntoViewIfNeeded: async () => {},
        getContentQuads: async (node: { backendNodeId: number }) => {
          const y = node.backendNodeId * 10
          return { quads: [[0, y, 50, y, 50, y + 10, 0, y + 10]] }
        },
      },
      Input: {
        dispatchMouseEvent: async (event: { type: string; y: number }) => {
          if (event.type === 'mouseReleased') {
            clicked.push(Math.floor(event.y / 10))
          }
        },
      },
      Accessibility: {
        getPartialAXTree: async () => ({ nodes: nodes.slice(0, 1) }),
        getFullAXTree: async () => ({ nodes }),
      },
      Runtime: {
        callFunctionOn: async (call: { functionDeclaration: string }) => ({
          result: {
            value: call.functionDeclaration.includes('expanded')
              ? { tag: 'div', role: 'listbox', expanded: null, controls: '' }
              : null,
          },
        }),
      },
    } as unknown as ProtocolApi
    const press = async () => {}
    return {
      clicked,
      select: (value: string) => selectInControl(session, { press }, 1, value),
    }
  }

  it('leaves an option alone that is chosen already', async () => {
    const page = listPage(true)
    expect(await page.select('Red')).toMatchObject({
      ok: true,
      selected: 'Red',
      note: '"Red" was already chosen, so nothing was changed.',
    })
    expect(page.clicked).toEqual([])
    expect(await page.select('Green')).toMatchObject({ ok: true })
    expect(page.clicked).toEqual([3])
  })

  it('clicks in a list that takes one, where the mark can mean the pointer', async () => {
    const page = listPage(false)
    expect(await page.select('Red')).toMatchObject({ ok: true })
    expect(page.clicked).toEqual([2])
  })
})

describe('a custom control read back', () => {
  const text = (value: string): ShownChoice => ({ text: value, near: '' })

  it('matches whole words, in either direction', () => {
    const kept = (chosen: string, shows: string) =>
      shownNote(chosen, text(shows), text(shows))?.includes(NOT_TAKEN)
    expect(kept('Male', 'Female')).toBe(true)
    expect(kept('1', '10')).toBe(true)
    expect(kept('Beta', 'Status: Beta')).toBe(false)
    expect(kept('Pro Best for teams', 'Pro')).toBe(false)
    expect(kept('C++ (GCC)', 'C++ (GCC)')).toBe(false)
  })
})

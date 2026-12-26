import { describe, expect, it } from 'bun:test'
import type { ProtocolApi } from '@roo/cdp-protocol/protocol-api'
import { parseHTML } from 'linkedom'
import { chooseByKeys, type ListState } from './select-keys'
import { selectInControl } from './select-widget'

/**
 * The shape of Ant Design: the options of the accessibility tree are a list
 * of no size with the active option and its neighbours, `multi` toggles.
 */
function keyList(
  labels: string[],
  options: {
    chosen?: string[]
    multi?: boolean
    /** Whether the list goes on at the top after its end. */
    round?: boolean
    /** Marks the active option as selected, not the chosen ones. */
    marksActive?: boolean
  } = {},
) {
  let active = 0
  let chosen = options.chosen ?? []
  const pressed: string[] = []
  const press = async (key: string) => {
    pressed.push(key)
    const last = labels.length - 1
    if (key === 'ArrowDown') {
      active = active < last ? active + 1 : options.round === false ? last : 0
    } else if (key === 'ArrowUp') {
      active = active > 0 ? active - 1 : options.round === false ? 0 : last
    } else if (key === 'Enter') {
      const label = labels[active] as string
      if (!options.multi) chosen = [label]
      else if (!chosen.includes(label)) chosen = [...chosen, label]
      else chosen = chosen.filter((other) => other !== label)
    }
  }
  const state = (): ListState => ({
    active: `o${active}`,
    expanded: 'true',
    options: labels
      .map((label, i) => ({
        id: `o${i}`,
        label,
        disabled: false,
        selected: options.marksActive ? i === active : chosen.includes(label),
      }))
      .slice(Math.max(0, active - 1), active + 2),
  })
  return {
    pressed,
    press,
    state,
    chosen: () => chosen,
    choose: (value: string) => chooseByKeys(async () => state(), press, value),
  }
}

const STATES = ['Alabama', 'Alaska', 'Arkansas', 'Kansas', 'New York']

describe('choosing with the arrow keys', () => {
  it('finds an option anywhere in the list', async () => {
    for (const round of [true, false]) {
      for (const [value, label] of [
        ['Alabama', 'Alabama'],
        ['Kansas', 'Kansas'],
        ['york', 'New York'],
        ['alaska', 'Alaska'],
      ] as const) {
        const list = keyList(STATES, { round })
        expect(await list.choose(value)).toMatchObject({
          ok: true,
          selected: label,
        })
        expect(list.chosen()).toEqual([label])
      }
    }
  })

  it('lists every option when none matches, and chooses nothing', async () => {
    const list = keyList(STATES)
    expect(await list.choose('Texas')).toMatchObject({
      ok: false,
      code: 'option_not_found',
      options: STATES,
    })
    expect(list.pressed).not.toContain('Enter')
  })

  it('adds to what is chosen and leaves an option alone that is chosen', async () => {
    const colors = ['Red', 'Green', 'Blue']
    const list = keyList(colors, { chosen: ['Red'], multi: true })
    expect(await list.choose('Red')).toMatchObject({
      ok: true,
      note: '"Red" was already chosen, so nothing was changed.',
    })
    expect(list.chosen()).toEqual(['Red'])
    expect(await list.choose('Blue')).toMatchObject({ ok: true })
    expect(list.chosen()).toEqual(['Red', 'Blue'])
  })

  it('chooses an option that is marked only because the keys are on it', async () => {
    const list = keyList(STATES, { marksActive: true })
    expect(await list.choose('Alabama')).toMatchObject({ ok: true })
    expect(list.chosen()).toEqual(['Alabama'])
  })

  it('leaves a control alone that names no active option', async () => {
    const pressed: string[] = []
    const outcome = await chooseByKeys(
      async () => ({ active: '', expanded: 'true', options: [] }),
      async (key) => void pressed.push(key),
      'Kansas',
    )
    expect(outcome).toBeUndefined()
    expect(pressed).toEqual(['ArrowDown'])
  })
})

describe('select in a control whose options have no size', () => {
  it('chooses with the keys instead of clicking what lies behind', async () => {
    const list = keyList(STATES)
    const { document } = parseHTML(
      '<html><body><input id="c" role="combobox" aria-expanded="true"></body></html>',
    )
    const control = document.getElementById('c') as HTMLElement
    const mice: unknown[] = []
    const shown = STATES.slice(0, 2)
    const nodes = [
      {
        nodeId: '1',
        backendDOMNodeId: 1,
        role: { value: 'combobox' },
        childIds: shown.map((_, i) => String(i + 2)),
      },
      ...shown.map((name, i) => ({
        nodeId: String(i + 2),
        backendDOMNodeId: i + 2,
        role: { value: 'option' },
        name: { value: name },
      })),
    ]
    const session = {
      DOM: {
        resolveNode: async (node: { backendNodeId: number }) => ({
          object: { objectId: String(node.backendNodeId) },
        }),
        scrollIntoViewIfNeeded: async () => {},
        getContentQuads: async () => ({ quads: [[8, 8, 8, 8, 8, 30, 8, 30]] }),
      },
      Input: { dispatchMouseEvent: async (event: unknown) => mice.push(event) },
      Accessibility: {
        getPartialAXTree: async () => ({ nodes: nodes.slice(0, 1) }),
        getFullAXTree: async () => ({ nodes }),
      },
      Runtime: {
        callFunctionOn: async (call: {
          functionDeclaration: string
          objectId: string
        }) => {
          if (call.functionDeclaration.includes('aria-activedescendant')) {
            return { result: { value: list.state() } }
          }
          const option = {
            getBoundingClientRect: () => ({ width: 0, height: 22 }),
            querySelectorAll: () => [],
          }
          if (call.functionDeclaration.includes('requestAnimationFrame')) {
            return { result: {} }
          }
          const fn = new Function(
            'CSS',
            `return (${call.functionDeclaration})`,
          )({ escape: (id: string) => id })
          const element = call.objectId === '1' ? control : option
          return { result: { value: fn.apply(element) } }
        },
      },
    } as unknown as ProtocolApi
    const choose = (value: string) =>
      selectInControl(session, { press: list.press }, 1, value)
    expect(await choose('Alaska')).toMatchObject({ ok: true })
    expect(list.chosen()).toEqual(['Alaska'])
    expect(await choose('Kansas')).toMatchObject({ ok: true })
    expect(list.chosen()).toEqual(['Kansas'])
    expect(mice).toEqual([])
  })
})

describe('select in a popup under a box without a size', () => {
  /**
   * An option of normal size at the point of the click, or cut off there so
   * that `behind` is hit. `.flat` hides its overflow and has no height.
   */
  async function choose(html: string, hit: 'option' | 'behind') {
    const { document } = parseHTML(html)
    const find = (id: string) => document.getElementById(id) as HTMLElement
    for (const element of document.querySelectorAll('*')) {
      const height = element.classList.contains('flat') ? 0 : 20
      Object.defineProperty(element, 'getBoundingClientRect', {
        value: () => ({ left: 0, top: 0, width: 90, height }),
      })
    }
    Object.defineProperty(document, 'elementFromPoint', {
      value: () => find(hit),
    })
    const nodes = [
      { nodeId: '1', backendDOMNodeId: 1, role: { value: 'combobox' } },
      {
        nodeId: '2',
        backendDOMNodeId: 2,
        role: { value: 'option' },
        name: { value: 'Kansas' },
      },
    ]
    let clicks = 0
    const session = {
      DOM: {
        resolveNode: async (node: { backendNodeId: number }) => ({
          object: { objectId: String(node.backendNodeId) },
        }),
        scrollIntoViewIfNeeded: async () => {},
        getContentQuads: async () => ({
          quads: [[0, 0, 90, 0, 90, 20, 0, 20]],
        }),
      },
      Input: {
        dispatchMouseEvent: async (event: { type: string }) => {
          if (event.type === 'mousePressed') clicks++
        },
      },
      Accessibility: {
        getPartialAXTree: async () => ({ nodes: nodes.slice(0, 1) }),
        getFullAXTree: async () => ({
          nodes: [{ nodeId: '0', childIds: ['1', '2'] }, ...nodes],
        }),
      },
      Runtime: {
        callFunctionOn: async (call: {
          functionDeclaration: string
          objectId: string
        }) => {
          if (call.functionDeclaration.includes('requestAnimationFrame')) {
            return { result: {} }
          }
          const fn = new Function(
            'getComputedStyle',
            `return (${call.functionDeclaration})`,
          )((element: Element) => ({
            overflow: element.classList.contains('flat') ? 'hidden' : 'visible',
          }))
          const element = find(call.objectId === '1' ? 'c' : 'option')
          return { result: { value: fn.apply(element) } }
        },
      },
    } as unknown as ProtocolApi
    const outcome = await selectInControl(
      session,
      { press: async () => {} },
      1,
      'Kansas',
    )
    return { ok: outcome.ok, clicks }
  }
  const control =
    '<button id="c" aria-expanded="true">State</button><p id="behind"></p>'
  const list = '<ul><li id="option"><b>Kansas</b></li></ul>'

  it('clicks an option when only the page itself has no height', async () => {
    for (const html of [
      `<html><body class="flat">${control}${list}</body></html>`,
      `<html class="flat"><body class="flat">${control}${list}</body></html>`,
    ]) {
      expect(await choose(html, 'option')).toEqual({ ok: true, clicks: 1 })
    }
  })

  it('goes by what lies at the click point under another such box', async () => {
    const html = `<html><body>${control}<div class="flat">${list}</div></body></html>`
    expect(await choose(html, 'option')).toEqual({ ok: true, clicks: 1 })
    expect(await choose(html, 'behind')).toEqual({ ok: false, clicks: 0 })
  })
})

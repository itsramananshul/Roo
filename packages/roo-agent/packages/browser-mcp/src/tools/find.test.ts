import { describe, expect, it } from 'bun:test'
import type { BrowserSession } from '@roo/browser-core/core/session'
import { boxFromQuad, collectDomInfo, find, pickAttributes } from './find'
import {
  type FindCandidate,
  normalizeText,
  parseQuery,
  parseSnapshotRefs,
  rankCandidates,
  suggestAction,
} from './find-score'
import { executeTool } from './framework'

const SNAPSHOT = [
  '- banner',
  '  - link "Home" [ref=e1]',
  '  - button "" [ref=e2]',
  '  - link "Basket (2)" [ref=e3]',
  '- main',
  '  - heading "Account" [level=2]',
  '  - textbox "Email" [required] [ref=e4]: "a@b.c"',
  '  - textbox "" [ref=e5]',
  '  - checkbox "Remember me" [checked] [ref=e6]',
  '  - button "Sign in" [ref=e7]',
  '  - button "Log in with Google" [disabled] [ref=e8]',
  '  - list "Results"',
  '    - listitem "Blue mug"',
  '      - button "Remove" [ref=e9]',
].join('\n')

function candidates(): FindCandidate[] {
  const parsed = parseSnapshotRefs(SNAPSHOT)
  return [...parsed.values()].map((line) => ({
    ref: line.ref,
    role: line.role,
    name: line.name,
    states: line.states,
    context: line.context,
    order: line.order,
    ...(line.value !== undefined && { value: line.value }),
    ...(line.ref === 'e5' && { attributes: { placeholder: 'Password' } }),
    ...(line.ref === 'e2' && {
      attributes: { ariaLabel: 'Open search', testId: 'search-toggle' },
    }),
  }))
}

describe('parseSnapshotRefs', () => {
  it('does not read states out of a text field value', () => {
    const parsed = parseSnapshotRefs(
      '  - textbox "Notes" [ref=e1]: "[done] call Bob [disabled]"',
    )
    expect(parsed.get('e1')).toMatchObject({
      role: 'textbox',
      name: 'Notes',
      states: [],
      value: '[done] call Bob [disabled]',
    })
  })

  it('extracts states, values and context per ref', () => {
    const parsed = parseSnapshotRefs(SNAPSHOT)
    expect(parsed.get('e4')).toMatchObject({
      role: 'textbox',
      name: 'Email',
      states: ['required'],
      value: 'a@b.c',
    })
    expect(parsed.get('e4')?.context).toContain('Account')
    expect(parsed.get('e9')?.context.slice(0, 2)).toEqual([
      'Blue mug',
      'Results',
    ])
    expect(parsed.get('e6')?.states).toEqual(['checked'])
  })
})

describe('rankCandidates', () => {
  it('maps login synonyms and prefers the enabled button', () => {
    const ranked = rankCandidates('click the login button', candidates(), 3)
    expect(ranked[0]?.ref).toBe('e7')
    expect(ranked.map((c) => c.ref)).toContain('e8')
  })

  it('matches basket to cart and search to an aria-labelled icon', () => {
    expect(rankCandidates('cart', candidates(), 1)[0]?.ref).toBe('e3')
    expect(rankCandidates('search', candidates(), 1)[0]?.ref).toBe('e2')
  })

  it('matches placeholder text and role words', () => {
    expect(rankCandidates('password field', candidates(), 1)[0]?.ref).toBe('e5')
    expect(rankCandidates('checkbox', candidates(), 1)[0]?.ref).toBe('e6')
  })

  it('uses row context for duplicate controls', () => {
    expect(rankCandidates('remove blue mug', candidates(), 1)[0]?.ref).toBe(
      'e9',
    )
  })

  it('treats E-mail address like email address', () => {
    expect(normalizeText('E-mail address')).toBe('email')
    const ranked = rankCandidates(
      'email address',
      [
        { ref: 'e1', role: 'link', name: 'Email support', order: 0 },
        { ref: 'e2', role: 'textbox', name: 'E-mail address', order: 1 },
      ],
      2,
    )
    expect(ranked[0]?.ref).toBe('e2')
  })

  it('returns nothing for unrelated queries and is deterministic', () => {
    expect(rankCandidates('quarterly revenue chart', candidates(), 5)).toEqual(
      [],
    )
    const a = rankCandidates('email', candidates(), 5)
    const b = rankCandidates('email', candidates(), 5)
    expect(a).toEqual(b)
  })

  it('separates role words from content', () => {
    const parsed = parseQuery('Find the search box')
    expect(parsed.tokens).toEqual(['search'])
    expect(parsed.roles?.has('searchbox')).toBe(true)
  })
})

function namesFor(query: string, controls: Array<[string, string]>): string[] {
  const listed = controls.map(([role, name], order) => ({
    ref: `e${order}`,
    role,
    name,
    order,
  }))
  return rankCandidates(query, listed, 5).map((found) => found.name)
}

describe('names in other scripts', () => {
  it('finds Chinese words inside longer names', () => {
    expect(namesFor('登录', [['button', '登录账号']])[0]).toBe('登录账号')
    expect(namesFor('搜索', [['textbox', '搜索商品']])[0]).toBe('搜索商品')
    expect(namesFor('登录按钮', [['button', '登录']])[0]).toBe('登录')
    expect(namesFor('退出', [['button', '退出登录']])[0]).toBe('退出登录')
  })

  it('keeps combining marks attached to their letters', () => {
    expect(normalizeText('खाता')).toBe('खाता')
    expect(normalizeText('खोजें')).toBe('खोजें')
    expect(
      namesFor('खोजें', [
        ['button', 'खाता'],
        ['button', 'खोजें'],
      ]),
    ).toEqual(['खोजें'])
  })
})

describe('a control that has exactly the asked name', () => {
  it.each([
    ['switch account', 'button', 'Account', 'button', 'Switch account'],
    ['select all', 'tab', 'All', 'checkbox', 'Select all'],
    ['show password', 'textbox', 'Password', 'button', 'Show password'],
    ['click show more', 'button', 'More', 'button', 'Show more'],
    ['where to buy', 'button', 'Buy', 'link', 'Where to buy'],
    ['box office', 'textbox', 'Office', 'link', 'Box office'],
    ['the box office link', 'textbox', 'Office', 'link', 'Box office'],
    [
      'Add to cart button',
      'button',
      'Add protection plan to cart',
      'button',
      'Add to cart',
    ],
    ['Add to list', 'button', 'Add to Wish List', 'button', 'Add to list'],
    ['C# course', 'link', 'C++ course', 'link', 'C# course'],
  ])('"%s" is not %s "%s"', (query, otherRole, other, role, name) => {
    expect(
      namesFor(query, [
        [otherRole, other],
        [role, name],
      ])[0],
    ).toBe(name)
  })

  it('still prefers the asked kind of control', () => {
    expect(
      namesFor('account field', [
        ['link', 'Account'],
        ['textbox', 'Account number'],
      ])[0],
    ).toBe('Account number')
  })
})

describe('a query made only of small words or control words', () => {
  const fields: Array<[string, string]> = [
    ['textbox', 'From'],
    ['textbox', 'To'],
    ['button', 'Select'],
  ]

  it.each([
    ['to field', 'To'],
    ['To', 'To'],
    ['Select', 'Select'],
    ['select button', 'Select'],
  ])('"%s" finds "%s"', (query, name) => {
    expect(namesFor(query, fields)[0]).toBe(name)
  })

  it('uses the words when they are only a part of the name', () => {
    expect(
      namesFor('the to field', [
        ['textbox', 'Where from?'],
        ['textbox', 'Where to?'],
      ])[0],
    ).toBe('Where to?')
    expect(namesFor('Select', [['button', 'Select size']])).toEqual([
      'Select size',
    ])
  })

  it('finds one-letter options and signs', () => {
    const options: Array<[string, string]> = [
      ['radio', 'B'],
      ['radio', 'A'],
      ['button', '+'],
    ]
    expect(namesFor('option A', options)[0]).toBe('A')
    expect(namesFor('A', options)).toEqual(['A'])
    expect(namesFor('+', options)).toEqual(['+'])
  })

  it('still lists every control of a kind', () => {
    expect(
      namesFor('the checkbox', [
        ['link', 'Checkbox demo'],
        ['checkbox', 'Remember me'],
        ['checkbox', 'Send news'],
      ]).slice(0, 2),
    ).toEqual(['Remember me', 'Send news'])
  })
})

describe('names with a capital letter inside', () => {
  it.each([
    ['paypal', 'Pay with card', 'PayPal'],
    ['paypal', 'Pay with card', 'Pay with PayPal'],
    ['PayPal', 'Pay with card', 'Pay with Paypal'],
    ['paypal button', 'Pay with card', 'Pay with PayPal'],
    ['javascript', 'Java', 'JavaScript course'],
    ['iphone', 'Phone cases', 'iPhone 17'],
  ])('"%s" is not "%s"', (query, other, name) => {
    expect(
      namesFor(query, [
        ['button', other],
        ['button', name],
      ])[0],
    ).toBe(name)
  })

  it('still matches the parts', () => {
    expect(namesFor('search', [['button', 'searchToggle']])).toEqual([
      'searchToggle',
    ])
  })
})

describe('suggestAction', () => {
  it('picks fill, select, check and click by role', () => {
    expect(suggestAction({ ref: 'e4', role: 'textbox' }, 2).args).toEqual({
      page: 2,
      kind: 'fill',
      ref: 'e4',
      value: '<text>',
    })
    expect(suggestAction({ ref: 'e1', role: 'combobox' }, 2).args.kind).toBe(
      'select',
    )
    expect(
      suggestAction({ ref: 'e6', role: 'checkbox', states: ['checked'] }, 2)
        .args.kind,
    ).toBe('uncheck')
    expect(suggestAction({ ref: 'e7', role: 'button' }, 2).args.kind).toBe(
      'click',
    )
  })

  it('suggests fill for a combobox that is a text field', () => {
    for (const tag of ['INPUT', 'TEXTAREA']) {
      expect(
        suggestAction({ ref: 'e1', role: 'combobox', tag }, 2).args.kind,
      ).toBe('fill')
    }
    for (const tag of ['SELECT', 'DIV', 'BUTTON']) {
      expect(
        suggestAction({ ref: 'e1', role: 'combobox', tag }, 2).args.kind,
      ).toBe('select')
    }
  })
})

describe('find helpers', () => {
  it('reads CDP flat attributes', () => {
    expect(
      pickAttributes([
        'class',
        'x',
        'placeholder',
        'Search products',
        'data-testid',
        'q',
      ]),
    ).toEqual({ placeholder: 'Search products', testId: 'q' })
    expect(pickAttributes(['class', 'x'])).toBeUndefined()
  })

  it('builds boxes from quads', () => {
    expect(
      boxFromQuad([10, 20, 110, 20, 110, 60, 10, 60], {
        width: 100,
        height: 100,
      }),
    ).toEqual({ x: 10, y: 20, width: 100, height: 40, inViewport: true })
    expect(
      boxFromQuad([10, 220, 50, 220, 50, 260, 10, 260], {
        width: 100,
        height: 100,
      }).inViewport,
    ).toBe(false)
  })
})

describe('DOM info', () => {
  it('reads attributes and row text inside shadow roots and iframes', async () => {
    let pierce: boolean | undefined
    const session = {
      DOM: {
        getDocument: async (params: { pierce?: boolean }) => {
          pierce = params.pierce
          return {
            root: {
              backendNodeId: 1,
              children: [
                {
                  backendNodeId: 10,
                  nodeName: 'DIV',
                  shadowRoots: [
                    {
                      backendNodeId: 11,
                      nodeName: '#document-fragment',
                      children: [
                        {
                          backendNodeId: 20,
                          nodeName: 'LI',
                          children: [
                            {
                              backendNodeId: 21,
                              nodeType: 3,
                              nodeValue: 'Red kettle ',
                            },
                            {
                              backendNodeId: 30,
                              nodeName: 'BUTTON',
                              attributes: ['data-testid', 'wishlist-open'],
                              children: [
                                {
                                  backendNodeId: 31,
                                  nodeType: 3,
                                  nodeValue: 'Remove',
                                },
                              ],
                            },
                          ],
                        },
                      ],
                    },
                  ],
                  contentDocument: {
                    backendNodeId: 40,
                    nodeName: '#document',
                    children: [
                      {
                        backendNodeId: 50,
                        nodeName: 'LI',
                        children: [
                          {
                            backendNodeId: 51,
                            nodeType: 3,
                            nodeValue: 'Green bowl ',
                          },
                          { backendNodeId: 60, nodeName: 'BUTTON' },
                        ],
                      },
                    ],
                  },
                },
              ],
            },
          }
        },
      },
    }
    const info = await collectDomInfo(
      session as unknown as Parameters<typeof collectDomInfo>[0],
    )
    expect(pierce).toBe(true)
    expect(info.rowText(30)).toBe('Red kettle')
    expect(info.rowText(60)).toBe('Green bowl')
    expect(info.attributes.get(30)).toEqual({ testId: 'wishlist-open' })
  })

  it('keeps row text near the top of a very long page', async () => {
    const rows = Array.from({ length: 6000 }, (_, index) => {
      const base = 1000 + index * 10
      return {
        backendNodeId: base,
        nodeName: 'TR',
        children: [
          {
            backendNodeId: base + 1,
            nodeName: 'TD',
            children: [
              {
                backendNodeId: base + 2,
                nodeType: 3,
                nodeValue: `Order number ${index + 1} `,
              },
            ],
          },
          {
            backendNodeId: base + 3,
            nodeName: 'TD',
            children: [
              {
                backendNodeId: base + 4,
                nodeName: 'BUTTON',
                children: [
                  { backendNodeId: base + 5, nodeType: 3, nodeValue: 'Remove' },
                ],
              },
            ],
          },
          {
            backendNodeId: base + 6,
            nodeName: 'TD',
            children: [
              {
                backendNodeId: base + 7,
                nodeName: 'A',
                children: [
                  { backendNodeId: base + 8, nodeType: 3, nodeValue: 'Open' },
                ],
              },
            ],
          },
        ],
      }
    })
    const session = {
      DOM: {
        getDocument: async () => ({
          root: { backendNodeId: 1, nodeName: '#document', children: rows },
        }),
      },
    }
    const info = await collectDomInfo(
      session as unknown as Parameters<typeof collectDomInfo>[0],
    )
    expect(info.rowText(1000 + 76 * 10 + 4)).toContain('Order number 77')
  })

  it('leaves out hidden text in a row', async () => {
    const session = {
      DOM: {
        getDocument: async () => ({
          root: {
            backendNodeId: 1,
            nodeName: '#document',
            children: [
              {
                backendNodeId: 10,
                nodeName: 'LI',
                children: [
                  { backendNodeId: 11, nodeType: 3, nodeValue: 'Blue mug ' },
                  {
                    backendNodeId: 12,
                    nodeName: 'SPAN',
                    attributes: ['style', 'display:none'],
                    children: [
                      {
                        backendNodeId: 13,
                        nodeType: 3,
                        nodeValue: 'Red kettle Red kettle',
                      },
                    ],
                  },
                  {
                    backendNodeId: 14,
                    nodeName: 'SPAN',
                    attributes: ['aria-hidden', 'true'],
                    children: [
                      { backendNodeId: 15, nodeType: 3, nodeValue: 'Ghost' },
                    ],
                  },
                  { backendNodeId: 20, nodeName: 'BUTTON' },
                ],
              },
            ],
          },
        }),
      },
    }
    const info = await collectDomInfo(
      session as unknown as Parameters<typeof collectDomInfo>[0],
    )
    expect(info.rowText(20)).toBe('Blue mug')
  })

  it('keeps the whole row text when the name comes after a long description', async () => {
    const session = {
      DOM: {
        getDocument: async () => ({
          root: {
            backendNodeId: 1,
            nodeName: '#document',
            children: [
              {
                backendNodeId: 10,
                nodeName: 'TR',
                children: [
                  {
                    backendNodeId: 11,
                    nodeName: 'TD',
                    children: [
                      {
                        backendNodeId: 12,
                        nodeType: 3,
                        nodeValue: `${'A long description of the item. '.repeat(5)}Red kettle `,
                      },
                    ],
                  },
                  { backendNodeId: 13, nodeName: 'BUTTON' },
                ],
              },
            ],
          },
        }),
      },
    }
    const info = await collectDomInfo(
      session as unknown as Parameters<typeof collectDomInfo>[0],
    )
    expect(info.rowText(13)).toContain('Red kettle')
  })
})

describe('find tool', () => {
  function fakeSession(
    options: { icons?: boolean; snapshotUrl?: string; cachedUrl?: string } = {},
  ): BrowserSession {
    const byRef = new Map(
      [...parseSnapshotRefs(SNAPSHOT).values()].map((line, index) => [
        line.ref,
        {
          ref: line.ref,
          backendNodeId: 100 + index,
          role: line.role,
          name: line.name,
          nth: 0,
          frameId: undefined,
        },
      ]),
    )
    const pageSession = {
      DOM: {
        getDocument: async () => ({
          root: {
            backendNodeId: 1,
            children: [
              {
                backendNodeId: 104,
                attributes: ['placeholder', 'Password', 'type', 'password'],
              },
              {
                backendNodeId: 200,
                nodeName: 'LI',
                children: [
                  { backendNodeId: 201, nodeType: 3, nodeValue: 'Red kettle ' },
                  {
                    backendNodeId: 108,
                    nodeName: 'BUTTON',
                    children: [
                      { backendNodeId: 202, nodeType: 3, nodeValue: 'Remove' },
                    ],
                  },
                ],
              },
            ],
          },
        }),
        getContentQuads: async () => ({
          quads: [[5, 5, 65, 5, 65, 25, 5, 25]],
        }),
      },
      Page: {
        getLayoutMetrics: async () => ({
          layoutViewport: { clientWidth: 800, clientHeight: 600 },
        }),
      },
    }
    // Control-hint pass: backend node 101 (ref e2, `button ""`) is an svg
    // sprite magnifier; everything else reads as a plain element.
    const hintSession = {
      DOM: {
        resolveNode: async ({ backendNodeId }: { backendNodeId: number }) => ({
          object: { objectId: `node-${backendNodeId}` },
        }),
      },
      Runtime: {
        callFunctionOn: async ({
          arguments: args,
        }: {
          arguments: Array<{ objectId: string }>
        }) => ({
          result: {
            value: args.map(({ objectId }) =>
              objectId === 'node-101'
                ? { svgUseHref: '/icons.svg#icon-search', attributes: {} }
                : { attributes: {} },
            ),
          },
        }),
        releaseObjectGroup: async () => ({}),
      },
    }
    return {
      observe: () => ({
        snapshot: async () => ({
          text: SNAPSHOT,
          refs: { byRef },
          url: options.snapshotUrl ?? 'https://shop.test/login',
        }),
        resolveRef: async (ref: string) => ({
          session: pageSession,
          backendNodeId: byRef.get(ref)?.backendNodeId,
        }),
        ...(options.icons && { frameSession: async () => hintSession }),
      }),
      pages: {
        getSession: async () => ({ session: pageSession }),
        getInfo: () => ({
          url: options.cachedUrl ?? 'https://shop.test/login',
        }),
      },
    } as unknown as BrowserSession
  }

  it('returns ranked candidates with boxes and suggested act calls', async () => {
    const result = await executeTool(
      find,
      { page: 3, query: 'password', limit: 2 },
      { session: fakeSession() },
    )
    expect(result.isError).toBeFalsy()
    const data = result.structuredContent as {
      count: number
      candidates: Array<{
        ref: string
        box?: unknown
        suggested: { args: Record<string, unknown> }
      }>
    }
    expect(data.candidates[0]?.ref).toBe('e5')
    expect(data.candidates[0]?.box).toEqual({
      x: 5,
      y: 5,
      width: 60,
      height: 20,
      inViewport: true,
    })
    expect(data.candidates[0]?.suggested.args).toEqual({
      page: 3,
      kind: 'fill',
      ref: 'e5',
      value: '<text>',
    })
    const text = (result.content[0] as { text: string }).text
    expect(text).toContain('UNTRUSTED_PAGE_CONTENT')
  })

  it('names the address of the fresh snapshot in its origin, not the cached tab address', async () => {
    const result = await executeTool(
      find,
      { page: 3, query: 'password', limit: 1 },
      {
        session: fakeSession({
          snapshotUrl: 'https://shop.test/account/password',
          cachedUrl: 'https://shop.test/login',
        }),
      },
    )
    const text = (result.content[0] as { text: string }).text
    expect(text).toContain('origin=https://shop.test/account/password')
    expect(text).not.toContain('origin=https://shop.test/login')
  })

  it('uses DOM row text the snapshot leaves out', async () => {
    const result = await executeTool(
      find,
      { page: 3, query: 'remove red kettle', limit: 1 },
      { session: fakeSession() },
    )
    const data = result.structuredContent as {
      candidates: Array<{ ref: string }>
    }
    expect(data.candidates[0]?.ref).toBe('e9')
  })

  describe('product cards built from plain blocks', () => {
    const names = [
      'Blue mug',
      'Green bowl',
      'White plate',
      'Glass jug',
      'Steel fork',
      'Wood spoon',
      'Red kettle',
      'Black pan',
    ]
    type Block = {
      backendNodeId: number
      nodeType?: number
      nodeName?: string
      nodeValue?: string
      attributes?: string[]
      children?: Block[]
    }

    function shopSession(
      card: (name: string, button: Block, block: BlockMaker) => Block,
      frameId?: string,
    ): BrowserSession {
      let id = 1000
      const block: BlockMaker = (className, ...children) => ({
        backendNodeId: id++,
        nodeName: 'DIV',
        attributes: ['class', className],
        children: children.map((child) =>
          typeof child === 'string'
            ? { backendNodeId: id++, nodeType: 3, nodeValue: child }
            : child,
        ),
      })
      const cards = names.map((name, index) =>
        card(
          name,
          { ...block('', 'Add to cart'), backendNodeId: 100 + index },
          block,
        ),
      )
      const byRef = new Map(
        names.map((_, index) => [
          `e${index + 1}`,
          {
            ref: `e${index + 1}`,
            backendNodeId: 100 + index,
            role: 'button',
            name: 'Add to cart',
            nth: index,
            frameId,
          },
        ]),
      )
      const session = {
        DOM: {
          getDocument: async () => ({
            root: frameId ? block('') : block('grid', ...cards),
          }),
          resolveNode: async ({
            backendNodeId,
          }: {
            backendNodeId: number
          }) => ({ object: { objectId: `${backendNodeId - 100}` } }),
        },
        Runtime: {
          callFunctionOn: async ({
            arguments: args,
          }: {
            arguments: Array<{ objectId: string }>
          }) => ({
            result: {
              value: args.map(({ objectId }) => ({
                containerText: `${names[Number(objectId)]} $9`,
              })),
            },
          }),
          releaseObjectGroup: async () => ({}),
        },
      }
      return {
        observe: () => ({
          snapshot: async () => ({
            text: [...byRef.keys()]
              .map((ref) => `- button "Add to cart" [ref=${ref}]`)
              .join('\n'),
            refs: { byRef },
            url: 'https://shop.test/',
          }),
          ...(frameId && { frameSession: async () => session }),
        }),
        pages: {
          getSession: async () => ({ session }),
          getInfo: () => ({ url: 'https://shop.test/' }),
        },
      } as unknown as BrowserSession
    }
    type BlockMaker = (
      className: string,
      ...children: Array<Block | string>
    ) => Block

    async function firstFor(session: BrowserSession) {
      const result = await executeTool(
        find,
        { page: 3, query: 'add red kettle to cart' },
        { session },
      )
      return (
        result.structuredContent as { candidates: Array<{ ref: string }> }
      ).candidates[0]?.ref
    }

    it.each([
      ['product-card', 'card-footer'],
      ['ProductCard', 'flex flex-row'],
      ['item', 'price-row'],
    ])('finds the button in the asked "%s"', async (outer, inner) => {
      const session = shopSession((name, button, block) =>
        block(outer, block('', name), block(inner, '$9', button)),
      )
      expect(await firstFor(session)).toBe('e7')
    })

    it('finds it inside a frame too', async () => {
      const session = shopSession((_, button) => button, 'frame-1')
      expect(await firstFor(session)).toBe('e7')
    })
  })

  it('leaves a frame-relative position out of the text and viewport check', async () => {
    const frameSession = {
      DOM: {
        getDocument: async () => ({
          root: { backendNodeId: 1, children: [] },
        }),
        getContentQuads: async () => ({
          quads: [[8, 8, 88, 8, 88, 29, 8, 29]],
        }),
      },
    }
    const mainSession = {
      DOM: { getDocument: async () => ({ root: { backendNodeId: 1 } }) },
      Page: {
        getLayoutMetrics: async () => ({
          layoutViewport: { clientWidth: 50, clientHeight: 50 },
        }),
      },
    }
    const ref = {
      ref: 'e1',
      backendNodeId: 50,
      role: 'button',
      name: 'Buy tickets',
      nth: 0,
      frameId: 'frame-1',
    }
    const session = {
      observe: () => ({
        snapshot: async () => ({
          text: '- button "Buy tickets" [ref=e1]',
          refs: { byRef: new Map([['e1', ref]]) },
          url: 'https://a.test/',
        }),
        frameSession: async () => frameSession,
        resolveRef: async () => ({ session: frameSession, backendNodeId: 50 }),
      }),
      pages: {
        getSession: async () => ({ session: mainSession }),
        getInfo: () => ({ url: 'https://a.test/' }),
      },
    } as unknown as BrowserSession
    const result = await executeTool(
      find,
      { page: 1, query: 'buy tickets' },
      { session },
    )
    const text = (result.content[0] as { text: string }).text
    expect(text).toContain('e1 button "Buy tickets"')
    expect(text).not.toContain('at (8,8')
    const data = result.structuredContent as {
      candidates: Array<{
        box?: { frameRelative?: boolean; inViewport: boolean }
      }>
    }
    expect(data.candidates[0]?.box).toMatchObject({
      frameRelative: true,
      inViewport: true,
    })
  })

  it('finds an icon-only button by the icon it shows', async () => {
    const result = await executeTool(
      find,
      { page: 3, query: 'search button', limit: 1 },
      { session: fakeSession({ icons: true }) },
    )
    const data = result.structuredContent as {
      candidates: Array<{ ref: string; hint?: string }>
    }
    expect(data.candidates[0]).toMatchObject({ ref: 'e2', hint: 'icon:search' })
    const text = (result.content[0] as { text: string }).text
    expect(text).toContain('e2 button "" [hint="icon:search"]')

    const without = await executeTool(
      find,
      { page: 3, query: 'search button', limit: 1 },
      { session: fakeSession() },
    )
    expect(
      (without.structuredContent as { candidates: Array<{ ref: string }> })
        .candidates[0]?.ref,
    ).not.toBe('e2')
  })

  it('reports no match without failing', async () => {
    const result = await executeTool(
      find,
      { page: 3, query: 'quarterly revenue chart' },
      { session: fakeSession() },
    )
    expect(result.isError).toBeFalsy()
    expect(result.structuredContent).toMatchObject({ count: 0 })
  })

  it('rejects unknown arguments', async () => {
    const result = await executeTool(
      find,
      { page: 3, query: 'x', fuzzy: true },
      { session: fakeSession() },
    )
    expect(result.isError).toBe(true)
  })
})

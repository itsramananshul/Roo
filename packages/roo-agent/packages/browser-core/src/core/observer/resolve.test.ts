import { describe, expect, test } from 'bun:test'
import type { ProtocolApi } from '@roo/cdp-protocol/protocol-api'
import type { AXNode } from '../snapshot/ax-types'
import { type RefEntry, RefMap } from '../snapshot/refs'
import { renderSnapshot } from '../snapshot/render'
import { fetchMarkup } from './ax-tree'
import { resolveRefEntry } from './resolve'

/** The node of the document itself. */
const DOCUMENT = 1

// Stubs the minimal CDP surface resolveRefEntry uses, so both tiers are exercised without a
// browser. (End-to-end staleness against a live DOM is covered by the
// integration test in apps/server/tests/browser/browser-core.)
function stubSession(opts: {
  live: Set<number>
  axTree?: AXNode[]
  markup?: string
  /** The text of the page's style rules. */
  styles?: string
  url?: string
  releases?: string[]
  /** Nodes taken out of the page that the browser has not cleaned up yet. */
  detached?: Set<number>
}): ProtocolApi {
  return {
    DOM: {
      getOuterHTML: async () => ({ outerHTML: opts.markup ?? '' }),
      resolveNode: async ({ backendNodeId }: { backendNodeId: number }) =>
        opts.live.has(backendNodeId) || backendNodeId === DOCUMENT
          ? { object: { objectId: `obj-${backendNodeId}` } }
          : Promise.reject(new Error('No node with given id')),
    },
    Accessibility: {
      getRootAXNode: async () => ({ node: { backendDOMNodeId: DOCUMENT } }),
      getFullAXTree: async () => ({ nodes: opts.axTree ?? [] }),
    },
    Runtime: {
      callFunctionOn: async (params: {
        objectId: string
        functionDeclaration: string
        arguments?: { value: unknown }[]
      }) => ({
        result: {
          value:
            params.objectId === `obj-${DOCUMENT}`
              ? new Function(`return (${params.functionDeclaration})`)().call(
                  documentOf(opts),
                  ...(params.arguments ?? []).map((each) => each.value),
                )
              : !opts.detached?.has(
                  Number(params.objectId.replace('obj-', '')),
                ),
        },
      }),
      releaseObject: async ({ objectId }: { objectId: string }) => {
        opts.releases?.push(objectId)
      },
    },
  } as unknown as ProtocolApi
}

/** As much of a document as is read of it. */
function documentOf(page: { styles?: string; url?: string }) {
  const rules = page.styles ? [{ cssText: page.styles }] : []
  return {
    URL: page.url ?? 'https://a.test/',
    styleSheets: [
      {
        disabled: false,
        media: { mediaText: '' },
        ownerNode: { localName: 'style', textContent: page.styles ?? '' },
        cssRules: rules,
      },
    ],
    querySelectorAll: () => [],
  }
}

function ax(nodeId: string, role: string, name: string, id?: number): AXNode {
  return {
    nodeId,
    role: { type: 'role', value: role },
    name: { type: 'computedString', value: name },
    ...(id !== undefined && { backendDOMNodeId: id }),
  }
}

/** One thing in a list: what a screen reader hears, and what only the eye sees. */
interface Row {
  text: string
  button: string
  look?: string
  checked?: boolean
  /** Any other state, for instance the chosen option of a list box. */
  state?: { name: string; value: boolean }
}

const rows = (...names: string[]): Row[] =>
  names.map((name) => ({ text: name, button: `Delete ${name}` }))

/** A page of rows, each with a button; `firstId` is the first button's node. */
function pageOf(list: Row[], firstId: number) {
  const nodes = list.flatMap((row, i) => [
    {
      ...ax(`text${i}`, 'checkbox', row.text),
      properties: [
        {
          name: 'checked' as const,
          value: { type: 'tristate' as const, value: String(!!row.checked) },
        },
        ...(row.state
          ? [
              {
                name: row.state.name,
                value: { type: 'boolean', value: row.state.value },
              },
            ]
          : []),
      ],
    },
    ax(`button${i}`, 'button', row.button, firstId + i),
  ])
  const root = {
    nodeId: 'root',
    role: { type: 'role' as const, value: 'RootWebArea' },
    childIds: nodes.map((node) => node.nodeId),
  }
  return {
    tree: [root, ...nodes] as AXNode[],
    markup: list
      .map((row) => `<li>${row.look ?? ''}${row.text}<b>${row.button}</b></li>`)
      .join(''),
  }
}

/** The ref of the button in row `index` of a snapshot of that page. */
async function refInSnapshot(
  list: Row[],
  index: number,
  styles?: string,
  url?: string,
): Promise<RefEntry> {
  const refs = new RefMap()
  const { tree, markup } = pageOf(list, 10)
  const session = stubSession({ live: new Set(), markup, styles, url })
  renderSnapshot(tree, { refs, markup: await fetchMarkup(session) })
  const found = ['e1', 'e2', 'e3', 'e4', 'e5', 'e6']
    .map((ref) => refs.get(ref))
    .find((entry) => entry?.backendNodeId === 10 + index)
  return found as RefEntry
}

describe('resolveRefEntry', () => {
  test('tier 1 returns the cached backendNodeId when still live', async () => {
    const releases: string[] = []
    const refs = new RefMap()
    const ref = refs.mint({ backendNodeId: 10, role: 'button', name: 'OK' })
    const resolved = await resolveRefEntry(
      stubSession({ live: new Set([10]), releases }),
      refs.get(ref) as never,
    )
    expect(resolved.backendNodeId).toBe(10)
    expect(releases).toEqual(['obj-10'])
  })

  for (const cleanedUp of [true, false]) {
    describe(`after a redraw, old nodes ${cleanedUp ? 'gone' : 'still in memory'}`, () => {
      const old = [10, 11, 12]
      /** Uses the ref once the page shows `now`, in new nodes from 20 up. */
      const use = (
        entry: RefEntry,
        now: Row[],
        styles?: string,
        url?: string,
      ) => {
        const { tree, markup } = pageOf(now, 20)
        return resolveRefEntry(
          stubSession({
            live: new Set([...(cleanedUp ? [] : old), 20, 21, 22, 23]),
            detached: new Set(old),
            axTree: tree,
            markup,
            styles,
            url,
          }),
          entry,
        )
      }

      test('finds the same button when the page shows the same', async () => {
        const entry = await refInSnapshot(rows('Ann', 'Bob', 'Cara'), 1)
        const resolved = await use(entry, rows('Ann', 'Bob', 'Cara'))
        expect(resolved.backendNodeId).toBe(21)
        expect(entry.backendNodeId).toBe(21)
      })

      test('refuses when a row went, came or changed place', async () => {
        for (const now of [
          rows('Bob', 'Cara'),
          rows('Dan', 'Ann', 'Bob', 'Cara'),
          rows('Cara', 'Bob', 'Ann'),
        ]) {
          const entry = await refInSnapshot(rows('Ann', 'Bob', 'Cara'), 1)
          await expect(use(entry, now)).rejects.toThrow(/Stale ref/)
        }
      })

      test('refuses when only the markup tells the things apart', async () => {
        const photo = (look: string) => [{ text: '', button: 'Delete', look }]
        for (const [was, now] of [
          [
            '<i style="background:url(1)"></i>',
            '<i style="background:url(2)"></i>',
          ],
          ['<img alt="" src="1">', '<img alt="" src="2">'],
          [
            '<svg><circle fill="red"/></svg>',
            '<svg><circle fill="blue"/></svg>',
          ],
          ['<i title="Ann"></i>', '<i title="Bob"></i>'],
        ] as const) {
          const entry = await refInSnapshot(photo(was), 0)
          await expect(use(entry, photo(now))).rejects.toThrow(/Stale ref/)
        }
      })

      test('refuses when the markup does not hold all the page shows', async () => {
        for (const look of [
          '<canvas width="9"></canvas>',
          '<iframe title="Message body"></iframe>',
          '<IFRAME>',
          '<frame src="/mail">',
          '<object data="/mail"></object>',
          '<embed src="/mail">',
          '<video autoplay></video>',
        ]) {
          const same = [{ text: '', button: 'Delete', look }]
          const entry = await refInSnapshot(same, 0)
          await expect(use(entry, same)).rejects.toThrow(/Stale ref/)
        }
      })

      test('refuses when only a style rule tells the things apart', async () => {
        const list = [{ text: '', button: 'Delete' }]
        const entry = await refInSnapshot(list, 0, '#photo{background:url(1)}')
        await expect(
          use(entry, list, '#photo{background:url(2)}'),
        ).rejects.toThrow(/Stale ref/)
      })

      test('refuses when only the address tells the things apart', async () => {
        const list = [{ text: 'Delete this file?', button: 'Delete' }]
        const [one, two] = ['https://a.test/?id=1', 'https://a.test/?id=2']
        const entry = await refInSnapshot(list, 0, undefined, one)
        await expect(use(entry, list, undefined, two)).rejects.toThrow(
          /Stale ref/,
        )
        const resolved = await use(entry, list, undefined, one)
        expect(resolved.backendNodeId).toBe(20)
      })

      test('refuses when a box was ticked meanwhile', async () => {
        const list = (checked: boolean) => [
          { text: 'Express', button: 'Pay', checked },
        ]
        const entry = await refInSnapshot(list(false), 0)
        await expect(use(entry, list(true))).rejects.toThrow(/Stale ref/)
      })

      test('refuses when only the selected option of a list box differs', async () => {
        const files = (chosen: string) =>
          ['monday.zip', 'tuesday.zip'].map((text) => ({
            text,
            button: `Delete ${text === 'monday.zip' ? 'chosen' : 'all'}`,
            state: { name: 'selected', value: text === chosen },
          }))
        const entry = await refInSnapshot(files('tuesday.zip'), 0)
        await expect(use(entry, files('monday.zip'))).rejects.toThrow(
          /Stale ref/,
        )
        const same = await refInSnapshot(files('tuesday.zip'), 0)
        const resolved = await use(same, files('tuesday.zip'))
        expect(resolved.backendNodeId).toBe(20)
      })

      test('refuses when any state the snapshot prints differs', async () => {
        for (const name of ['disabled', 'expanded', 'required', 'selected']) {
          const list = (value: boolean) => [
            { text: 'Express', button: 'Pay', state: { name, value } },
          ]
          const entry = await refInSnapshot(list(true), 0)
          await expect(use(entry, list(false))).rejects.toThrow(/Stale ref/)
        }
      })

      test('finds the button when only the keyboard went elsewhere', async () => {
        const list = (value: boolean) => [
          { text: 'Express', button: 'Pay', state: { name: 'focused', value } },
        ]
        const entry = await refInSnapshot(list(true), 0)
        expect((await use(entry, list(false))).backendNodeId).toBe(20)
      })

      test('refuses when several have the same role and name', async () => {
        const list = ['1', '2', '3'].map(() => ({
          text: 'John Smith',
          button: 'Delete',
        }))
        const entry = await refInSnapshot(list, 1)
        await expect(use(entry, list)).rejects.toThrow(/Stale ref/)
      })
    })
  }

  test('throws when a stale ref cannot be re-found', async () => {
    const refs = new RefMap()
    const ref = refs.mint({ backendNodeId: 10, role: 'button', name: 'Gone' })
    await expect(
      resolveRefEntry(
        stubSession({ live: new Set(), axTree: [] }),
        refs.get(ref) as never,
      ),
    ).rejects.toThrow(/Stale ref/)
  })
})

import { describe, expect, test } from 'bun:test'
import type { ProtocolApi } from '@roo/cdp-protocol/protocol-api'
import type { AXNode } from '../snapshot/ax-types'
import { RefMap } from '../snapshot/refs'
import { renderSnapshot } from '../snapshot/render'
import { resolveRefEntry } from './resolve'

// Stubs the minimal CDP surface resolveRefEntry uses, so both tiers are exercised without a
// browser. (End-to-end staleness against a live DOM is covered by the
// integration test in apps/server/tests/browser/browser-core.)
function stubSession(opts: {
  live: Set<number>
  axTree?: AXNode[]
  releases?: string[]
  /** Nodes taken out of the page that the browser has not cleaned up yet. */
  detached?: Set<number>
}): ProtocolApi {
  return {
    DOM: {
      resolveNode: async ({ backendNodeId }: { backendNodeId: number }) =>
        opts.live.has(backendNodeId)
          ? { object: { objectId: `obj-${backendNodeId}` } }
          : Promise.reject(new Error('No node with given id')),
    },
    Accessibility: {
      getFullAXTree: async () => ({ nodes: opts.axTree ?? [] }),
    },
    Runtime: {
      callFunctionOn: async ({ objectId }: { objectId: string }) => ({
        result: {
          value: !opts.detached?.has(Number(objectId.replace('obj-', ''))),
        },
      }),
      releaseObject: async ({ objectId }: { objectId: string }) => {
        opts.releases?.push(objectId)
      },
    },
  } as unknown as ProtocolApi
}

function ax(nodeId: string, role: string, name: string, id?: number): AXNode {
  return {
    nodeId,
    role: { type: 'role', value: role },
    name: { type: 'computedString', value: name },
    ...(id !== undefined && { backendDOMNodeId: id }),
  }
}

/** A list of people, each with a Delete button; `firstId` is the first button's node. */
function peopleTree(names: string[], firstId: number): AXNode[] {
  const rows = names.map((name, i) => [
    ax(`text${i}`, 'StaticText', name),
    ax(`del${i}`, 'button', 'Delete', firstId + i),
  ])
  return [
    {
      nodeId: 'root',
      role: { type: 'role', value: 'RootWebArea' },
      childIds: rows.flat().map((node) => node.nodeId),
    },
    ...rows.flat(),
  ]
}

/** Refs of the Delete buttons of a snapshot of those people. */
function snapshotOf(names: string[], firstId: number) {
  const refs = new RefMap()
  renderSnapshot(peopleTree(names, firstId), { refs })
  const deleteOf = (name: string) =>
    refs.get(`e${names.indexOf(name) + 1}`) as never
  return { refs, deleteOf }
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
      /** The page now shows `names`, in new nodes from 20 up. */
      const redrawn = (names: string[]) =>
        stubSession({
          live: new Set([...(cleanedUp ? [] : old), 20, 21, 22, 23]),
          detached: new Set(old),
          axTree: peopleTree(names, 20),
        })

      test('finds the same button when the page shows the same', async () => {
        const { deleteOf } = snapshotOf(['Ann', 'Bob', 'Cara'], 10)
        const entry = deleteOf('Bob') as { backendNodeId: number }
        const resolved = await resolveRefEntry(
          redrawn(['Ann', 'Bob', 'Cara']),
          entry as never,
        )
        expect(resolved.backendNodeId).toBe(21)
        expect(entry.backendNodeId).toBe(21)
      })

      test('refuses when a row went, came or changed place', async () => {
        for (const names of [
          ['Bob', 'Cara'],
          ['Dan', 'Ann', 'Bob', 'Cara'],
          ['Cara', 'Bob', 'Ann'],
        ]) {
          const { deleteOf } = snapshotOf(['Ann', 'Bob', 'Cara'], 10)
          await expect(
            resolveRefEntry(redrawn(names), deleteOf('Bob')),
          ).rejects.toThrow(/Stale ref/)
        }
      })

      test('refuses when the only row belongs to someone else now', async () => {
        const { deleteOf } = snapshotOf(['Ann'], 10)
        await expect(
          resolveRefEntry(redrawn(['Bob']), deleteOf('Ann')),
        ).rejects.toThrow(/Stale ref/)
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

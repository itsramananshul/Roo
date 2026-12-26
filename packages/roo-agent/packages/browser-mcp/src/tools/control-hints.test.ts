import { describe, expect, it } from 'bun:test'
import type { RefEntry } from '@roo/browser-core/core/snapshot/refs'
import type { ProtocolApi } from '@roo/cdp-protocol/protocol-api'
import { parseHTML } from 'linkedom'
import { collectControlHints } from './control-hints'

const HTML = `<html><body>
  <header><button id="b1" class="btn"><svg><use href="/sprite.svg#icon-search"></use></svg></button></header>
  <ul>
    <li><span>Red kettle</span> <button id="b2">Remove</button> <button id="b3"><i class="fa-solid fa-heart"></i></button></li>
    <li><span>Blue mug</span> <button id="b4">Remove</button> <button id="b5"><i class="fa-solid fa-heart"></i></button></li>
  </ul>
  <button id="b6">Checkout</button>
</body></html>`

/** CDP fake over a linkedom document: backendNodeId N is the element with id "bN". */
function fakeFrame(html: string) {
  const { document } = parseHTML(html)
  const objects = new Map<string, unknown>()
  const calls = { resolve: 0, callFunctionOn: 0, released: 0 }
  const session = {
    DOM: {
      resolveNode: async ({ backendNodeId }: { backendNodeId: number }) => {
        calls.resolve++
        const el = document.getElementById(`b${backendNodeId}`)
        if (!el) throw new Error('No node with given id found')
        const objectId = `obj-${backendNodeId}`
        objects.set(objectId, el)
        return { object: { objectId } }
      },
    },
    Runtime: {
      callFunctionOn: async (params: {
        functionDeclaration: string
        objectId: string
        arguments: Array<{ objectId: string }>
      }) => {
        calls.callFunctionOn++
        const fn = new Function(`return (${params.functionDeclaration})`)()
        const value = fn.apply(
          objects.get(params.objectId),
          params.arguments.map((arg) => objects.get(arg.objectId)),
        )
        return { result: { value: JSON.parse(JSON.stringify(value)) } }
      },
      releaseObjectGroup: async () => {
        calls.released++
        objects.clear()
        return {}
      },
    },
  }
  return { session: session as unknown as ProtocolApi, calls }
}

function entry(
  ref: string,
  backendNodeId: number,
  role: string,
  name: string,
  frameId?: string,
): RefEntry {
  return { ref, backendNodeId, role, name, frameId }
}

function refsOf(entries: RefEntry[]) {
  return { byRef: new Map(entries.map((e) => [e.ref, e])) } as never
}

describe('collectControlHints', () => {
  it('names icons and rows for icon-only and duplicate controls in one call per frame', async () => {
    const frame = fakeFrame(HTML)
    const hints = await collectControlHints(
      { frameSession: async () => frame.session },
      {
        refs: refsOf([
          entry('e1', 1, 'button', ''),
          entry('e2', 2, 'button', 'Remove'),
          entry('e3', 3, 'button', ''),
          entry('e4', 4, 'button', 'Remove'),
          entry('e5', 5, 'button', ''),
          entry('e6', 6, 'button', 'Checkout'),
        ]),
      },
    )

    expect(hints.get('e1')).toEqual({ hint: 'icon:search', icon: 'search' })
    expect(hints.get('e2')?.hint).toBe('in:Red kettle')
    expect(hints.get('e3')).toEqual({
      hint: 'icon:heart; in:Red kettle Remove',
      icon: 'heart',
      container: 'Red kettle Remove',
    })
    expect(hints.get('e4')?.hint).toBe('in:Blue mug')
    expect(hints.has('e6')).toBe(false)
    // Five controls need hints, but the DOM is read in a single batched call.
    expect(frame.calls.callFunctionOn).toBe(1)
    expect(frame.calls.released).toBe(1)
  })

  it('batches per frame and skips frames or nodes that cannot be read', async () => {
    const main = fakeFrame(HTML)
    const child = fakeFrame(
      '<html><body><li>Green pot <button id="b7"><i class="bi bi-trash"></i></button></li></body></html>',
    )
    const hints = await collectControlHints(
      {
        frameSession: async (frameId) => {
          if (frameId === 'gone')
            throw new Error('Page 1 has no attached session')
          return frameId === 'child' ? child.session : main.session
        },
      },
      {
        refs: refsOf([
          entry('e1', 1, 'button', ''),
          entry('e8', 99, 'button', ''),
          entry('e7', 7, 'button', '', 'child'),
          entry('e9', 9, 'button', '', 'gone'),
        ]),
      },
    )

    expect(hints.get('e1')?.icon).toBe('search')
    expect(hints.get('e7')).toEqual({
      hint: 'icon:trash; in:Green pot',
      icon: 'trash',
      container: 'Green pot',
    })
    expect(hints.has('e8')).toBe(false)
    expect(hints.has('e9')).toBe(false)
    expect(main.calls.callFunctionOn).toBe(1)
    expect(child.calls.callFunctionOn).toBe(1)
  })

  it('makes no CDP calls when every control is named and unique', async () => {
    const frame = fakeFrame(HTML)
    const hints = await collectControlHints(
      { frameSession: async () => frame.session },
      { refs: refsOf([entry('e6', 6, 'button', 'Checkout')]) },
    )
    expect(hints.size).toBe(0)
    expect(frame.calls.resolve).toBe(0)
  })
})

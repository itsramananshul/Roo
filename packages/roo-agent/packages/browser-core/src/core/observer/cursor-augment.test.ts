import { describe, expect, test } from 'bun:test'
import type { ProtocolApi } from '@roo/cdp-protocol/protocol-api'
import { parseHTML } from 'linkedom'
import { findCursorHits } from './cursor-augment'

function markerAttrFrom(expression: string): string {
  return /setAttribute\("(data-__bcid-[^"]+)"/.exec(expression)?.[1] ?? ''
}

describe('cursor scan in frames', () => {
  test('scans the document of a same-site frame, not the top document', async () => {
    const calls: { expression: string; contextId?: number }[] = []
    const session = {
      Page: {
        createIsolatedWorld: async ({ frameId }: { frameId: string }) => {
          expect(frameId).toBe('child')
          return { executionContextId: 7 }
        },
      },
      Runtime: {
        evaluate: async ({
          expression,
          contextId,
        }: {
          expression: string
          contextId?: number
        }) => {
          calls.push({ expression, contextId })
          if (expression.includes('var out=[]')) {
            return {
              result: {
                value:
                  contextId === 7
                    ? [{ marker: '0', reasons: ['cursor:pointer'] }]
                    : [{ marker: '9', reasons: ['onclick'] }],
              },
            }
          }
          if (expression.includes('removeAttribute')) {
            return { result: { value: 0 } }
          }
          return {
            result: {
              objectId: contextId === 7 ? 'obj-frame' : 'obj-main',
            },
          }
        },
      },
      DOM: {
        getDocument: async () => ({
          root: {
            backendNodeId: 1,
            children: [
              {
                backendNodeId: 42,
                attributes: [
                  markerAttrFrom(
                    calls.find((call) => call.expression.includes('var out=[]'))
                      ?.expression ?? '',
                  ),
                  '0',
                ],
              },
            ],
          },
        }),
      },
    } as unknown as ProtocolApi

    const hits = await findCursorHits(session, 'child')

    expect([...hits.keys()]).toEqual([42])
    expect(hits.get(42)).toEqual(['cursor:pointer'])
    expect(calls.length).toBeGreaterThan(0)
    expect(calls.every((call) => call.contextId === 7)).toBe(true)
  })

  test('resolves all hits with one DOM read instead of one query per hit', async () => {
    let evaluateCalls = 0
    let describeCalls = 0
    let getDocumentCalls = 0
    let markerAttr = ''
    const session = {
      Runtime: {
        evaluate: async ({ expression }: { expression: string }) => {
          evaluateCalls += 1
          if (expression.includes('var out=[]')) {
            markerAttr = markerAttrFrom(expression)
            return {
              result: {
                value: Array.from({ length: 20 }, (_, index) => ({
                  marker: String(index),
                  reasons: ['cursor:pointer'],
                })),
              },
            }
          }
          if (expression.includes('removeAttribute')) {
            return { result: { value: 0 } }
          }
          const marker = /==="(\d+)"/.exec(expression)?.[1]
          return { result: { objectId: `obj-${marker ?? '0'}` } }
        },
      },
      DOM: {
        describeNode: async ({ objectId }: { objectId: string }) => {
          describeCalls += 1
          return {
            node: { backendNodeId: 100 + Number(objectId.slice(4)) },
          }
        },
        getDocument: async () => {
          getDocumentCalls += 1
          return {
            root: {
              backendNodeId: 1,
              nodeName: '#document',
              children: Array.from({ length: 20 }, (_, index) => ({
                backendNodeId: 100 + index,
                nodeName: 'DIV',
                attributes: [markerAttr, String(index)],
              })),
            },
          }
        },
      },
    } as unknown as ProtocolApi

    const hits = await findCursorHits(session)

    expect(hits.size).toBe(20)
    expect(hits.get(100)).toEqual(['cursor:pointer'])
    expect(describeCalls).toBe(0)
    expect(getDocumentCalls).toBe(1)
    expect(evaluateCalls).toBe(2)
  })

  test('overlapping scans keep their own markers', async () => {
    const { document } = parseHTML(
      '<html><body><div id="a" style="cursor:pointer">A</div><div id="b" style="cursor:pointer">B</div></body></html>',
    )
    const elements = Array.from(document.querySelectorAll<HTMLElement>('div'))
    const backendIds = new Map<HTMLElement, number>([
      [elements[0] as HTMLElement, 101],
      [elements[1] as HTMLElement, 102],
    ])
    for (const element of elements) {
      element.getBoundingClientRect = () =>
        ({ width: 100, height: 20 }) as DOMRect
    }
    const style = (element: HTMLElement) => ({
      cursor: (element.getAttribute('style') ?? '').includes('cursor:pointer')
        ? 'pointer'
        : 'auto',
    })
    let markFirstBlocked: (() => void) | undefined
    const firstBlocked = new Promise<void>((resolve) => {
      markFirstBlocked = resolve
    })
    let releaseFirst: (() => void) | undefined
    const firstReleased = new Promise<void>((resolve) => {
      releaseFirst = resolve
    })
    let domCalls = 0
    const objects = new Map<string, HTMLElement>()
    let nextObject = 1
    const domTree = () => ({
      root: {
        backendNodeId: 1,
        nodeName: '#document',
        children: elements.map((element) => ({
          backendNodeId: backendIds.get(element as HTMLElement),
          nodeName: 'DIV',
          attributes: Array.from(element.attributes).flatMap((attr) => [
            attr.name,
            attr.value,
          ]),
        })),
      },
    })
    const blockFirst = async () => {
      domCalls += 1
      if (domCalls === 1) {
        markFirstBlocked?.()
        await firstReleased
      }
    }
    const session = {
      Runtime: {
        evaluate: async ({
          expression,
          returnByValue,
        }: {
          expression: string
          returnByValue?: boolean
        }) => {
          const value = new Function(
            'document',
            'getComputedStyle',
            `return (${expression})`,
          )(document, style)
          if (!returnByValue) {
            const objectId = value ? `obj${nextObject++}` : undefined
            if (objectId) objects.set(objectId, value as HTMLElement)
            return { result: objectId ? { objectId } : {} }
          }
          return { result: { value } }
        },
      },
      DOM: {
        describeNode: async ({ objectId }: { objectId: string }) => {
          await blockFirst()
          return {
            node: {
              backendNodeId: backendIds.get(
                objects.get(objectId) as HTMLElement,
              ),
            },
          }
        },
        getDocument: async () => {
          await blockFirst()
          return domTree()
        },
      },
    } as unknown as ProtocolApi

    const first = findCursorHits(session)
    await firstBlocked
    const second = await findCursorHits(session)
    releaseFirst?.()
    const firstHits = await first

    expect(second.size).toBe(2)
    expect(firstHits.size).toBe(2)
  })

  test('finds clickable boxes inside a shadow root', async () => {
    const { document } = parseHTML(
      '<html><body><div id="h"></div><button>Shadow button</button></body></html>',
    )
    const host = document.getElementById('h') as HTMLElement
    const shadow = host.attachShadow({ mode: 'open' })
    shadow.innerHTML =
      '<div id="sd" style="cursor:pointer;width:100px;height:20px" onclick="1">Shadow div</div><button>Shadow button</button>'
    const shadowDiv = shadow.querySelector('#sd') as HTMLElement
    const elements: HTMLElement[] = []
    const collect = (root: ParentNode) => {
      for (const element of root.querySelectorAll<HTMLElement>('*')) {
        elements.push(element)
        if (element.shadowRoot) collect(element.shadowRoot)
      }
    }
    collect(document.body)
    const backendIds = new Map<HTMLElement, number>()
    for (const [index, element] of elements.entries()) {
      backendIds.set(element, 100 + index)
      element.getBoundingClientRect = () =>
        ({ width: 100, height: 20 }) as DOMRect
    }
    const style = (element: HTMLElement) => ({
      cursor: (element.getAttribute('style') ?? '').includes('cursor:pointer')
        ? 'pointer'
        : 'auto',
    })
    let nextObject = 1
    const session = {
      Runtime: {
        evaluate: async ({
          expression,
          returnByValue,
        }: {
          expression: string
          returnByValue?: boolean
        }) => {
          const value = new Function(
            'document',
            'getComputedStyle',
            `return (${expression})`,
          )(document, style)
          if (!returnByValue) {
            const objectId = value ? `obj${nextObject++}` : undefined
            return { result: objectId ? { objectId } : {} }
          }
          return { result: { value } }
        },
      },
      DOM: {
        getDocument: async () => ({
          root: {
            backendNodeId: 1,
            children: elements
              .filter((element) =>
                Array.from(element.attributes).some((attr) =>
                  attr.name.startsWith('data-__bcid'),
                ),
              )
              .map((element) => ({
                backendNodeId: backendIds.get(element),
                attributes: Array.from(element.attributes).flatMap((attr) => [
                  attr.name,
                  attr.value,
                ]),
              })),
          },
        }),
      },
    } as unknown as ProtocolApi

    const hits = await findCursorHits(session)

    const shadowDivId = backendIds.get(shadowDiv) as number
    expect(hits.get(shadowDivId)).toContain('cursor:pointer')
    expect(
      Array.from(shadowDiv.attributes).some((attr) =>
        attr.name.startsWith('data-__bcid'),
      ),
    ).toBe(false)
  })
})

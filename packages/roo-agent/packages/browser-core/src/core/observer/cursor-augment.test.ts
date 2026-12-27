import { describe, expect, test } from 'bun:test'
import type { ProtocolApi } from '@roo/cdp-protocol/protocol-api'
import { parseHTML } from 'linkedom'
import { findCursorHits } from './cursor-augment'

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
                attributes: ['data-__bcid', '0'],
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
    const session = {
      Runtime: {
        evaluate: async ({ expression }: { expression: string }) => {
          evaluateCalls += 1
          if (expression.includes('var out=[]')) {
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
                attributes: ['data-__bcid', String(index)],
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
              .filter((element) => element.hasAttribute('data-__bcid'))
              .map((element) => ({
                backendNodeId: backendIds.get(element),
                attributes: [
                  'data-__bcid',
                  element.getAttribute('data-__bcid') as string,
                ],
              })),
          },
        }),
      },
    } as unknown as ProtocolApi

    const hits = await findCursorHits(session)

    const shadowDivId = backendIds.get(shadowDiv) as number
    expect(hits.get(shadowDivId)).toContain('cursor:pointer')
    expect(shadowDiv.hasAttribute('data-__bcid')).toBe(false)
  })
})

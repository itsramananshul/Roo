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
        describeNode: async ({ objectId }: { objectId: string }) => ({
          node: { backendNodeId: objectId === 'obj-frame' ? 42 : 99 },
        }),
      },
    } as unknown as ProtocolApi

    const hits = await findCursorHits(session, 'child')

    expect([...hits.keys()]).toEqual([42])
    expect(hits.get(42)).toEqual(['cursor:pointer'])
    expect(calls.length).toBeGreaterThan(0)
    expect(calls.every((call) => call.contextId === 7)).toBe(true)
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
    const objects = new Map<string, HTMLElement>()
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
            if (objectId) objects.set(objectId, value as HTMLElement)
            return { result: objectId ? { objectId } : {} }
          }
          return { result: { value } }
        },
      },
      DOM: {
        describeNode: async ({ objectId }: { objectId: string }) => {
          const element = objects.get(objectId)
          return {
            node: { backendNodeId: element && backendIds.get(element) },
          }
        },
      },
    } as unknown as ProtocolApi

    const hits = await findCursorHits(session)

    const shadowDivId = backendIds.get(shadowDiv) as number
    expect(hits.get(shadowDivId)).toContain('cursor:pointer')
    expect(shadowDiv.hasAttribute('data-__bcid')).toBe(false)
  })
})

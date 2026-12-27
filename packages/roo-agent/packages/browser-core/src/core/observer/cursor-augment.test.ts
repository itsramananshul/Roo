import { describe, expect, test } from 'bun:test'
import type { ProtocolApi } from '@roo/cdp-protocol/protocol-api'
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
})

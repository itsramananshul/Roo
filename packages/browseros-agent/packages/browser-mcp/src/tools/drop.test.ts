import { afterAll, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { BrowserSession } from '@browseros/browser-core/core/session'
import { dataItems, drop } from './drop'
import { executeTool } from './framework'

const dir = mkdtempSync(join(tmpdir(), 'drop-test-'))
const file = join(dir, 'photo.png')
writeFileSync(file, 'png')
afterAll(() => rmSync(dir, { recursive: true, force: true }))

interface FakeOptions {
  accepts?: boolean
  nativeFiles?: boolean
}

function fakeBrowser(options: FakeOptions = {}) {
  const calls: string[] = []
  let probe:
    | {
        dragover: boolean
        accepted: boolean
        drop: boolean
        files: number
        types: string[]
      }
    | undefined
  const session = {
    DOM: {
      scrollIntoViewIfNeeded: async () => ({}),
      getContentQuads: async () => ({
        quads: [[0, 0, 100, 0, 100, 50, 0, 50]],
      }),
      resolveNode: async () => ({ object: { objectId: 'target' } }),
      describeNode: async () => ({ node: { backendNodeId: 77 } }),
      setFileInputFiles: async (params: { files: string[] }) => {
        calls.push(`DOM.setFileInputFiles ${params.files.length}`)
      },
    },
    Input: {
      dispatchDragEvent: async (params: {
        type: string
        data: { files?: string[]; items: Array<{ mimeType: string }> }
      }) => {
        calls.push(`drag ${params.type}`)
        if (!probe) return
        if (params.type === 'dragOver') {
          probe.dragover = true
          probe.accepted = options.accepts ?? true
        }
        if (params.type === 'drop') {
          probe.drop = true
          probe.files = options.nativeFiles
            ? (params.data.files?.length ?? 0)
            : 0
          probe.types = params.data.items.map((item) => item.mimeType)
        }
      },
    },
    Runtime: {
      callFunctionOn: async (params: {
        functionDeclaration: string
        arguments?: Array<{ value?: unknown }>
      }) => {
        const fn = params.functionDeclaration
        if (fn.includes('addEventListener')) {
          probe = {
            dragover: false,
            accepted: false,
            drop: false,
            files: 0,
            types: [],
          }
          return { result: { value: true } }
        }
        if (fn.includes('rec.remove') || fn.includes('defaultView[key]')) {
          return { result: { value: probe ? { ...probe } : null } }
        }
        if (fn.includes("createElement('input')")) {
          calls.push('create input')
          return { result: { objectId: 'input' } }
        }
        if (fn.includes('new DataTransfer')) {
          calls.push('synthetic drop')
          return {
            result: { value: { files: 1, types: ['Files'], handled: true } },
          }
        }
        if (fn.includes('this.remove()')) calls.push('remove input')
        return { result: {} }
      },
      releaseObject: async () => ({}),
    },
  }
  const browser = {
    observe: () => ({
      resolveRef: async () => ({ session, backendNodeId: 5 }),
    }),
    pages: { getInfo: () => undefined },
  } as unknown as BrowserSession
  return { browser, calls }
}

describe('drop tool', () => {
  it('builds drag items from text, html and url', () => {
    expect(dataItems({ text: 'a', url: 'https://x.test' })).toEqual([
      { mimeType: 'text/plain', data: 'a' },
      { mimeType: 'text/uri-list', data: 'https://x.test' },
    ])
  })

  it('uses the native drop when the page receives the files', async () => {
    const { browser, calls } = fakeBrowser({ nativeFiles: true })
    const result = await executeTool(
      drop,
      { page: 1, ref: 'e4', file },
      { session: browser },
    )
    expect(result.isError).toBeFalsy()
    expect(calls).toEqual(['drag dragEnter', 'drag dragOver', 'drag drop'])
    expect(result.structuredContent).toMatchObject({
      via: 'native',
      files: 1,
      received: { files: 1 },
    })
  })

  it('falls back to a synthetic drop with real files when native files are dropped', async () => {
    const { browser, calls } = fakeBrowser({ nativeFiles: false })
    const result = await executeTool(
      drop,
      { page: 1, ref: 'e4', files: [file] },
      { session: browser },
    )
    expect(calls).toEqual([
      'drag dragEnter',
      'drag dragOver',
      'drag drop',
      'create input',
      'DOM.setFileInputFiles 1',
      'synthetic drop',
      'remove input',
    ])
    expect(result.structuredContent).toMatchObject({
      via: 'synthetic',
      received: { files: 1, handled: true },
    })
  })

  it('cancels the native drag when the target does not accept it', async () => {
    const { browser, calls } = fakeBrowser({ accepts: false })
    const result = await executeTool(
      drop,
      { page: 1, ref: 'e4', text: 'hello' },
      { session: browser },
    )
    expect(calls.slice(0, 3)).toEqual([
      'drag dragEnter',
      'drag dragOver',
      'drag dragCancel',
    ])
    expect(calls).toContain('synthetic drop')
    expect((result.content[0] as { text: string }).text).toContain(
      'did not accept a native drag',
    )
  })

  it('rejects missing files and empty drops', async () => {
    const { browser } = fakeBrowser()
    const missing = await executeTool(
      drop,
      { page: 1, ref: 'e4', file: join(dir, 'nope.png') },
      { session: browser },
    )
    expect(missing.isError).toBe(true)
    expect(
      (await executeTool(drop, { page: 1, ref: 'e4' }, { session: browser }))
        .isError,
    ).toBe(true)
  })
})

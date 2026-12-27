import { describe, expect, it } from 'bun:test'
import type { ProtocolApi } from '@roo/cdp-protocol/protocol-api'
import type { Observer } from '../observer/observer'
import type { PageManager } from '../pages'
import { Input } from './input'

function fakeFileInput(el: Record<string, unknown>) {
  const sent: string[][] = []
  const session = {
    DOM: {
      resolveNode: async () => ({ object: { objectId: 'f' } }),
      setFileInputFiles: async (p: { files: string[] }) => {
        sent.push(p.files)
      },
    },
    Runtime: {
      callFunctionOn: async (p: { functionDeclaration: string }) => ({
        result: {
          value: new Function(`return (${p.functionDeclaration})`)().call(el),
        },
      }),
    },
  } as unknown as ProtocolApi
  const observer = {
    resolveRef: async () => ({ session, backendNodeId: 7 }),
  } as unknown as Observer
  return { sent, input: new Input(observer, {} as PageManager, 1) }
}

describe('uploadFile', () => {
  it('refuses several files for an input that takes one', async () => {
    const { sent, input } = fakeFileInput({ type: 'file', multiple: false })
    await expect(input.uploadFile('e1', ['/a', '/b'])).rejects.toThrow(
      'one file',
    )
    expect(sent).toEqual([])
    await input.uploadFile('e1', ['/a'])
    expect(sent).toEqual([['/a']])
  })

  it('sends several to one that takes them', async () => {
    const { sent, input } = fakeFileInput({ type: 'file', multiple: true })
    await input.uploadFile('e1', ['/a', '/b'])
    expect(sent).toEqual([['/a', '/b']])
  })

  it('reports a folder that a background tab did not list', async () => {
    const { input } = fakeFileInput({
      type: 'file',
      webkitdirectory: true,
      files: [],
    })
    await expect(input.uploadFile('e1', ['/folder'])).rejects.toThrow(
      'tab is in front',
    )
  })

  it('accepts a folder once the input lists its files', async () => {
    const el: Record<string, unknown> = {
      type: 'file',
      webkitdirectory: true,
      files: [],
    }
    const { sent, input } = fakeFileInput(el)
    setTimeout(() => {
      el.files = ['/folder/a.txt', '/folder/b.txt']
    }, 20)
    await input.uploadFile('e1', ['/folder'])
    expect(sent).toEqual([['/folder']])
  })

  it('refuses several folders for a folder input', async () => {
    const { sent, input } = fakeFileInput({
      type: 'file',
      multiple: true,
      webkitdirectory: true,
      files: ['/already/there.txt'],
    })
    await expect(input.uploadFile('e1', ['/one', '/two'])).rejects.toThrow(
      'one folder',
    )
    expect(sent).toEqual([])
  })
})

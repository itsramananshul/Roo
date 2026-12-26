import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ProtocolApi } from '@roo/cdp-protocol/protocol-api'
import { getToolOutputDir } from '../tool-output-dir'
import { ownFile } from './own-file'
import { decodeIn, TRANSCRIPT_LIMITS } from './video/transcript'

let dir = ''
let outputDir = ''
const previous = process.env.ROO_DIR

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'own-file-test-'))
  process.env.ROO_DIR = dir
  outputDir = await getToolOutputDir()
})
afterAll(() => {
  if (previous === undefined) delete process.env.ROO_DIR
  else process.env.ROO_DIR = previous
  rmSync(dir, { recursive: true, force: true })
})

const raw = (path: string, base = 'http://127.0.0.1:9105/files/raw') =>
  `${base}?path=${encodeURIComponent(path)}`

describe('ownFile', () => {
  it('finds a file in the tool output folder and nothing else', async () => {
    const made = join(outputDir, 'report 1.pdf')
    writeFileSync(made, 'made')
    const outside = join(dir, 'secret.txt')
    writeFileSync(outside, 'secret')
    const link = join(outputDir, 'link.txt')
    symlinkSync(outside, link)

    expect(await ownFile(raw(made))).toEqual({ path: made, size: 4 })
    for (const url of [
      raw(outside),
      raw(link),
      raw(join(outputDir, '..', 'secret.txt')),
      raw(outputDir),
      raw(join(outputDir, 'gone.pdf')),
      raw('report 1.pdf'),
      raw(made, 'https://example.test/files/raw'),
      raw(made, 'http://127.0.0.1:9105/other'),
      'http://127.0.0.1:9105/files/raw',
      'not a url',
    ]) {
      expect(`${url} ${await ownFile(url)}`).toBe(`${url} undefined`)
    }
  })
})

describe('decoding the audio of one of Roo’s own files', () => {
  it('hands the page the file instead of fetching it there', async () => {
    const bytes = new Uint8Array(TRANSCRIPT_LIMITS.PUSH_BYTES + 1000)
    for (let i = 0; i < bytes.length; i++) bytes[i] = i % 251
    const path = join(outputDir, 'talk.wav')
    writeFileSync(path, bytes)

    let decoded: Uint8Array | undefined
    const page: Record<PropertyKey, unknown> = {}
    class OfflineAudioContext {
      async decodeAudioData(buffer: ArrayBuffer) {
        decoded = new Uint8Array(buffer)
        return {
          length: 4,
          duration: 1,
          sampleRate: 4,
          numberOfChannels: 1,
          getChannelData: () => new Float32Array([0, 0.5, -0.5, 1]),
        }
      }
    }
    // Runs what the tool sends in a stand-in page whose fetch() is refused.
    const session = {
      Runtime: {
        evaluate: async ({ expression }: { expression: string }) => ({
          result: {
            value: await new Function(
              'window',
              'OfflineAudioContext',
              'fetch',
              `return ${expression}`,
            )(page, OfflineAudioContext, async () => {
              return new Response(null, { status: 403 })
            }),
          },
        }),
      },
    } as unknown as ProtocolApi

    const { result, audio } = await decodeIn(session, raw(path), 0, null)

    expect(result).toMatchObject({ ok: true, bytes: bytes.length })
    expect(Buffer.from(decoded ?? []).equals(Buffer.from(bytes))).toBe(true)
    expect(audio?.pcm.length).toBe(4)
    expect(Object.getOwnPropertySymbols(page)).toEqual([])
  })
})

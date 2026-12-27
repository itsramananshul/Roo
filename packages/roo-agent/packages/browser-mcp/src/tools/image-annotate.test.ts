import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { BrowserSession } from '@roo/browser-core/core/session'
import { Jimp } from 'jimp'
import { setDocumentReadScope } from '../documents/read-policy'
import { glyph, normalizeCharacter, unsupportedCharacters } from './bitmap-font'
import { executeTool as executeToolRaw, type ToolResult } from './framework'
import {
  drawShapes,
  image_annotate,
  measureText,
  parseColor,
} from './image-annotate'
import {
  createBrowserOutputFileAccess,
  withBrowserOutputFileAccess,
} from './output-file'

// The tools follow document_read's path policy; these fixtures live in a temp
// dir, so the tests run as an agent with that dir as its workspace.
const access = createBrowserOutputFileAccess()
const executeTool: typeof executeToolRaw = (...args) =>
  withBrowserOutputFileAccess(access, () => executeToolRaw(...args))

let dir: string
let sourcePath: string
const previous = process.env.ROO_DIR
const WHITE = { r: 255, g: 255, b: 255 }
const RED = { r: 0xe1, g: 0x1d, b: 0x48 }

async function whitePng(width: number, height: number): Promise<Buffer> {
  const image = new Jimp({ width, height, color: 0xffffffff })
  return image.getBuffer('image/png')
}

async function pixels(path: string) {
  const image = await Jimp.read(readFileSync(path))
  return (x: number, y: number) => {
    const index = (y * image.bitmap.width + x) * 4
    const data = image.bitmap.data
    return { r: data[index], g: data[index + 1], b: data[index + 2] }
  }
}

function textOf(result: ToolResult): string {
  return result.content
    .map((item) => ('text' in item ? item.text : ''))
    .join('\n')
}

function outputPath(result: ToolResult): string {
  expect(result.isError).toBeFalsy()
  return (result.structuredContent as { path: string }).path
}

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'image-annotate-'))
  setDocumentReadScope(access, { readOnly: false, workspaceDir: dir })
  process.env.ROO_DIR = join(dir, 'state')
  sourcePath = join(dir, 'shot.png')
  writeFileSync(sourcePath, await whitePng(200, 120))
})
afterAll(() => {
  if (previous === undefined) delete process.env.ROO_DIR
  else process.env.ROO_DIR = previous
  rmSync(dir, { recursive: true, force: true })
})

describe('image_annotate helpers', () => {
  it('parses hex and named colors, falling back to red', () => {
    expect(parseColor('#00ff00')).toEqual({ r: 0, g: 255, b: 0 })
    expect(parseColor('#0f0')).toEqual({ r: 0, g: 255, b: 0 })
    expect(parseColor('blue')).toEqual({ r: 0x25, g: 0x63, b: 0xeb })
    expect(parseColor('nonsense')).toEqual(RED)
  })

  it('has a glyph for every printable ASCII character', () => {
    for (let code = 32; code < 127; code++) {
      const rows = glyph(String.fromCharCode(code))
      expect(rows).toHaveLength(8)
      for (const row of rows) expect(row).toHaveLength(5)
    }
    expect(measureText('ab', 2)).toEqual({ width: 22, height: 16 })
  })

  it('draws accents, currency and arrows, and folds curly punctuation', () => {
    expect(unsupportedCharacters('Größe: 5 €')).toEqual([])
    expect(unsupportedCharacters('Łódź café → it’s 5×3')).toEqual([])
    expect(unsupportedCharacters('e\u0301')).toEqual([])
    expect(glyph('e\u0301')).toEqual(glyph('é'))
    expect(measureText('e\u0301', 1)).toEqual(measureText('é', 1))
    expect(normalizeCharacter('’')).toBe("'")
    expect(normalizeCharacter('—')).toBe('-')
    expect(glyph('ö')).not.toEqual(glyph('?'))
    expect(glyph('ß')).not.toEqual(glyph('?'))
    expect(glyph('€')).not.toEqual(glyph('?'))
    expect(unsupportedCharacters('価格')).toEqual(['価', '格'])
  })
})

describe('image_annotate', () => {
  it('draws a rectangle, an arrow and a label onto a new PNG', async () => {
    const result = await executeTool(
      image_annotate,
      {
        path: sourcePath,
        shapes: [
          { type: 'rect', x: 20, y: 40, width: 60, height: 40, thickness: 3 },
          { type: 'arrow', x: 190, y: 110, toX: 140, toY: 60, color: 'blue' },
          { type: 'text', x: 120, y: 5, text: 'Hi', color: '#000000' },
        ],
      },
      { session: {} as BrowserSession },
    )
    const path = outputPath(result)
    expect(result.content[0]).toMatchObject({
      type: 'image',
      mimeType: 'image/png',
    })
    const at = await pixels(path)
    expect(at(20, 60)).toEqual(RED) // left border
    expect(at(50, 41)).toEqual(RED) // top border
    expect(at(50, 60)).toEqual(WHITE) // inside stays untouched
    expect(at(141, 61)).toEqual({ r: 0x25, g: 0x63, b: 0xeb }) // arrow tip
    expect(at(121, 6)).toEqual({ r: 0, g: 0, b: 0 }) // black label box padding
    // The source image is unchanged.
    const original = await pixels(sourcePath)
    expect(original(20, 60)).toEqual(WHITE)
  })

  it('annotates a fresh page screenshot in CSS pixels', async () => {
    // A 2x device-pixel screenshot of a 100px-wide viewport.
    const shot = (await whitePng(200, 100)).toString('base64')
    const session = {
      screenshot: async () => ({
        data: shot,
        mimeType: 'image/png',
        annotations: [],
      }),
      pages: {
        getSession: async () => ({
          session: {
            Runtime: { evaluate: async () => ({ result: { value: 100 } }) },
          },
        }),
      },
    } as unknown as BrowserSession
    const result = await executeTool(
      image_annotate,
      {
        page: 1,
        shapes: [
          { type: 'rect', x: 10, y: 10, width: 20, height: 20, thickness: 1 },
        ],
        filename: 'marked',
      },
      { session },
    )
    const path = outputPath(result)
    expect(path.endsWith('marked.png')).toBe(true)
    const at = await pixels(path)
    expect(at(20, 30)).toEqual(RED) // CSS (10,15) -> device (20,30)
    expect(at(10, 30)).toEqual(WHITE)
  })

  it('names characters it cannot draw in the result', async () => {
    const bitmap = {
      width: 120,
      height: 60,
      data: new Uint8Array(120 * 60 * 4).fill(255),
    }
    const shapes = [{ type: 'text' as const, x: 2, y: 2, text: '価格' }]
    expect(drawShapes(bitmap, shapes, 1)).toEqual([])
    const result = await executeTool(
      image_annotate,
      { path: sourcePath, shapes },
      { session: {} as BrowserSession },
    )
    expect(result.isError).toBeFalsy()
    expect(textOf(result)).toContain('Could not draw')
    expect(textOf(result)).toContain('価')
    expect(textOf(result)).toContain('格')
    expect(result.structuredContent).toMatchObject({
      unsupportedCharacters: ['価', '格'],
    })
  })

  it('validates the source and shape fields', async () => {
    const both = await executeTool(
      image_annotate,
      {
        path: sourcePath,
        page: 1,
        shapes: [{ type: 'text', x: 0, y: 0, text: 'x' }],
      },
      { session: { pages: {} } as unknown as BrowserSession },
    )
    expect(both.isError).toBe(true)
    const missing = await executeTool(
      image_annotate,
      { path: sourcePath, shapes: [{ type: 'arrow', x: 0, y: 0 }] },
      { session: {} as BrowserSession },
    )
    expect(missing.isError).toBe(true)
  })
})

import { describe, expect, it } from 'bun:test'
import {
  attachmentSendError,
  clampAttachmentName,
  createAttachmentStager,
  MAX_ATTACHMENT_BYTES,
  type StagedAttachment,
  stageAttachment,
  stageAttachments,
  toFilePart,
} from './attachments'

function restoreGlobal(name: string, value: unknown) {
  if (value === undefined) {
    Reflect.deleteProperty(globalThis, name)
    return
  }
  Reflect.set(globalThis, name, value)
}

describe('stageAttachment', () => {
  it('uses the recompressed blob media type for large images', async () => {
    const originalCreateImageBitmap = Reflect.get(
      globalThis,
      'createImageBitmap',
    )
    const originalOffscreenCanvas = Reflect.get(globalThis, 'OffscreenCanvas')
    const originalHTMLCanvasElement = Reflect.get(
      globalThis,
      'HTMLCanvasElement',
    )

    class FakeOffscreenCanvas {
      width: number
      height: number

      constructor(width: number, height: number) {
        this.width = width
        this.height = height
      }

      getContext() {
        return {
          fillStyle: '',
          fillRect() {},
          drawImage() {},
        }
      }

      async convertToBlob(options: { type?: string }) {
        return new Blob([new Uint8Array([9, 8, 7])], {
          type: options.type ?? 'image/jpeg',
        })
      }
    }

    try {
      Reflect.set(globalThis, 'createImageBitmap', async () => ({
        width: 4096,
        height: 2048,
        close() {},
      }))
      Reflect.set(globalThis, 'OffscreenCanvas', FakeOffscreenCanvas)
      Reflect.set(globalThis, 'HTMLCanvasElement', class HTMLCanvasElement {})

      const file = new File([new Uint8Array(2 * 1024 * 1024)], 'shot.png', {
        type: 'image/png',
      })

      const result = await stageAttachment(file)

      expect(result.ok).toBe(true)
      if (!result.ok) throw new Error(result.error.message)
      expect(result.attachments[0].mediaType).toBe('image/jpeg')
      expect(result.attachments[0].dataUrl).toStartWith(
        'data:image/jpeg;base64,',
      )
      expect(result.attachments[0].payload).toMatchObject({
        kind: 'image',
        mediaType: 'image/jpeg',
        dataUrl: result.attachments[0].dataUrl,
      })
    } finally {
      restoreGlobal('createImageBitmap', originalCreateImageBitmap)
      restoreGlobal('OffscreenCanvas', originalOffscreenCanvas)
      restoreGlobal('HTMLCanvasElement', originalHTMLCanvasElement)
    }
  })
})

describe('stageAttachment long screenshots', () => {
  /** Runs `work` with images of the given measures, by file name. */
  async function withImages(
    images: Record<string, [width: number, height: number]>,
    work: () => Promise<void>,
  ) {
    const names = ['createImageBitmap', 'OffscreenCanvas', 'HTMLCanvasElement']
    const originals = names.map((name) => Reflect.get(globalThis, name))
    const sizes: Array<[number, number]> = []
    const drawn: Array<{ from: number; to: number }> = []
    class FakeOffscreenCanvas {
      constructor(width: number, height: number) {
        sizes.push([width, height])
      }
      getContext() {
        return {
          fillStyle: '',
          fillRect() {},
          drawImage(...args: number[]) {
            if (args.length === 9)
              drawn.push({ from: args[2], to: args[2] + args[4] })
          },
        }
      }
      async convertToBlob() {
        return new Blob([new Uint8Array([9, 8, 7])], { type: 'image/jpeg' })
      }
    }
    try {
      Reflect.set(globalThis, 'createImageBitmap', async (file: File) => {
        const size = images[file.name]
        if (!size) throw new Error('not an image')
        return { width: size[0], height: size[1], close() {} }
      })
      Reflect.set(globalThis, 'OffscreenCanvas', FakeOffscreenCanvas)
      Reflect.set(globalThis, 'HTMLCanvasElement', class HTMLCanvasElement {})
      await work()
    } finally {
      names.forEach((name, index) => {
        restoreGlobal(name, originals[index])
      })
    }
    return { sizes, drawn }
  }
  const png = (name: string, bytes = 2_700_000) =>
    new File([new Uint8Array(bytes)], name, { type: 'image/png' })

  it('splits a tall screenshot into readable tiles instead of a thin strip', async () => {
    const { sizes, drawn } = await withImages(
      { 'long-page.png': [1200, 12000] },
      async () => {
        const result = await stageAttachment(png('long-page.png'))
        if (!result.ok) throw new Error(result.error.message)
        expect(result.attachments.map((item) => item.name)).toEqual(
          [1, 2, 3, 4, 5, 6, 7].map((n) => `long-page (${n}/7).png`),
        )
        for (const attachment of result.attachments) {
          expect(attachment.kind).toBe('image')
          expect(attachment.mediaType).toBe('image/jpeg')
          expect(attachment.dataUrl).toStartWith('data:image/jpeg;base64,')
        }
      },
    )
    expect(
      sizes.every(([width, height]) => width === 1200 && height <= 2000),
    ).toBe(true)
    // Nothing is left out, and a line of text on an edge is whole in one tile.
    expect(drawn[0].from).toBe(0)
    expect(drawn.at(-1)?.to).toBe(12000)
    for (const [index, { from }] of drawn.entries()) {
      if (index > 0) expect(drawn[index - 1].to - from).toBe(80)
    }
  })

  it('splits a long page of text though its file is small', async () => {
    await withImages(
      {
        'text.png': [1200, 12000],
        'icon.png': [64, 64],
        'chart.png': [3000, 500],
      },
      async () => {
        const text = await stageAttachment(png('text.png', 90_000))
        expect(text.ok && text.attachments.length).toBe(7)
        for (const name of ['icon.png', 'chart.png', 'broken.png']) {
          const other = await stageAttachment(png(name, 90_000))
          expect([name, other.ok && other.attachments.length]).toEqual([
            name,
            1,
          ])
          expect(other.ok && other.attachments[0]?.mediaType).toBe('image/png')
        }
      },
    )
  })

  it('attaches a long screenshot in the places that are left', async () => {
    const images = { 'long.png': [1200, 12000] as [number, number] }
    const notes = Array.from(
      { length: 8 },
      (_, index) => new File(['x'], `${index}.txt`, { type: 'text/plain' }),
    )
    const { sizes } = await withImages(images, async () => {
      const first = await stageAttachments([png('long.png'), ...notes], [])
      expect(first.errors.map((error) => error.code)).toEqual(['hard_to_read'])
      expect(first.staged.map((item) => item.name)).toEqual([
        'long (1/2).png',
        'long (2/2).png',
        ...notes.map((file) => file.name),
      ])
      const last = await stageAttachments(
        [png('long.png')],
        first.staged.slice(0, 9),
      )
      expect(last.errors).toEqual([
        {
          code: 'hard_to_read',
          message:
            'The text in "long.png" may be too small to read, because the picture is very long. Attach it alone, or in shorter parts.',
        },
      ])
      expect(last.staged.map((item) => item.name)).toEqual(['long.png'])
    })
    for (const size of sizes)
      expect(Math.max(...size)).toBeLessThanOrEqual(2048)
  })

  it('says so when a long screenshot takes all places or stays too small', async () => {
    const images: Record<string, [number, number]> = {
      'page.png': [1200, 12_000],
      'full.png': [1200, 19_000],
      'endless.png': [1200, 60_000],
      'small-file.png': [1200, 12_000],
      'photo.png': [4000, 3000],
    }
    await withImages(images, async () => {
      const said = async (name: string, taken = 0, bytes?: number) => {
        const existing = Array.from({ length: taken }, (_, index) => ({
          id: `${index}`,
          kind: 'file' as const,
          mediaType: 'text/plain',
          name: `${index}.txt`,
          size: 1,
          payload: {
            kind: 'file' as const,
            mediaType: 'text/plain',
            name: `${index}.txt`,
            dataUrl: 'data:,',
          },
        }))
        const { staged, errors } = await stageAttachments(
          [png(name, bytes)],
          existing,
        )
        return [staged.length, ...errors.map((error) => error.message)]
      }
      expect(await said('page.png')).toEqual([7])
      expect(await said('photo.png', 9)).toEqual([1])
      expect(await said('full.png')).toEqual([
        10,
        '"full.png" was split into 10 parts so that it can be read. No more files fit in this message.',
      ])
      expect(await said('endless.png')).toEqual([
        10,
        'The text in "endless.png" may be too small to read, because the picture is very long. Attach it in shorter parts.',
        '"endless.png" was split into 10 parts so that it can be read. No more files fit in this message.',
      ])
      expect(await said('small-file.png', 9, 90_000)).toHaveLength(2)
    })
  })
})

describe('stageAttachment transparent images', () => {
  it('paints a white background before encoding a large image as JPEG', async () => {
    const originalCreateImageBitmap = Reflect.get(
      globalThis,
      'createImageBitmap',
    )
    const originalOffscreenCanvas = Reflect.get(globalThis, 'OffscreenCanvas')
    const originalHTMLCanvasElement = Reflect.get(
      globalThis,
      'HTMLCanvasElement',
    )
    const calls: string[] = []

    class FakeOffscreenCanvas {
      width: number
      height: number

      constructor(width: number, height: number) {
        this.width = width
        this.height = height
      }

      getContext() {
        let fillStyle = ''
        return {
          set fillStyle(value: string) {
            fillStyle = value
            calls.push(`fillStyle:${value}`)
          },
          get fillStyle() {
            return fillStyle
          },
          fillRect(x: number, y: number, width: number, height: number) {
            calls.push(`fillRect:${x},${y},${width},${height}`)
          },
          drawImage() {
            calls.push('drawImage')
          },
        }
      }

      async convertToBlob(options: { type?: string }) {
        return new Blob([new Uint8Array([9, 8, 7])], {
          type: options.type ?? 'image/jpeg',
        })
      }
    }

    try {
      Reflect.set(globalThis, 'createImageBitmap', async () => ({
        width: 2400,
        height: 2400,
        close() {},
      }))
      Reflect.set(globalThis, 'OffscreenCanvas', FakeOffscreenCanvas)
      Reflect.set(globalThis, 'HTMLCanvasElement', class HTMLCanvasElement {})

      const file = new File([new Uint8Array(2 * 1024 * 1024)], 'logo.png', {
        type: 'image/png',
      })
      const result = await stageAttachment(file)

      expect(result.ok).toBe(true)
      expect(calls.indexOf('drawImage')).toBeGreaterThan(-1)
      const fillIndex = calls.findIndex((call) => call.startsWith('fillStyle:'))
      expect(calls[fillIndex]).toBe('fillStyle:#ffffff')
      expect(calls[fillIndex + 1]).toBe('fillRect:0,0,2048,2048')
      expect(fillIndex + 1).toBeLessThan(calls.indexOf('drawImage'))
    } finally {
      restoreGlobal('createImageBitmap', originalCreateImageBitmap)
      restoreGlobal('OffscreenCanvas', originalOffscreenCanvas)
      restoreGlobal('HTMLCanvasElement', originalHTMLCanvasElement)
    }
  })
})

describe('stageAttachment documents', () => {
  it('sends a document as its bytes with a media type from the extension', async () => {
    const file = new File(['# Notes'], 'notes.md', { type: '' })
    const result = await stageAttachment(file)
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error(result.error.message)
    expect(result.attachments[0]).toMatchObject({
      kind: 'file',
      mediaType: 'text/markdown',
      name: 'notes.md',
      size: 7,
    })
    expect(toFilePart(result.attachments[0])).toEqual({
      type: 'file',
      mediaType: 'text/markdown',
      filename: 'notes.md',
      url: 'data:text/markdown;base64,IyBOb3Rlcw==',
    })
  })

  it('accepts PDFs and Office files and refuses legacy and unknown formats', async () => {
    const pdf = await stageAttachment(
      new File(['%PDF-1.4'], 'scan.pdf', { type: 'application/pdf' }),
    )
    expect(pdf.ok).toBe(true)
    const xlsx = await stageAttachment(new File(['PK'], 'costs.xlsx'))
    expect(xlsx.ok && xlsx.attachments[0]?.mediaType).toBe(
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    )
    const legacy = await stageAttachment(new File(['x'], 'old.doc'))
    expect(!legacy.ok && legacy.error.message).toContain('.docx')
    const zip = await stageAttachment(
      new File(['PK'], 'bundle.zip', { type: 'application/zip' }),
    )
    expect(!zip.ok && zip.error.code).toBe('unsupported_type')
  })

  it('refuses a file over 25 MB before reading it', async () => {
    const big = new File([new Uint8Array(1)], 'huge.pdf', {
      type: 'application/pdf',
    })
    Object.defineProperty(big, 'size', { value: MAX_ATTACHMENT_BYTES + 1 })
    const result = await stageAttachment(big)
    expect(!result.ok && result.error.code).toBe('too_large')
  })

  it('accepts a 25 MB document', async () => {
    const file = new File([new Uint8Array(MAX_ATTACHMENT_BYTES)], 'big.pdf', {
      type: 'application/pdf',
    })
    const result = await stageAttachment(file)
    expect(result.ok).toBe(true)
  })

  it('skips the same document dropped twice but keeps same-named images', async () => {
    const doc = () => new File(['a,b'], 'data.csv', { type: 'text/csv' })
    const first = await stageAttachments([doc()], [])
    const second = await stageAttachments([doc()], first.staged)
    expect(second.staged).toEqual([])
    const image = () =>
      new File([new Uint8Array(4)], 'image.png', { type: 'image/png' })
    const images = await stageAttachments([image(), image()], [])
    expect(images.staged).toHaveLength(2)
  })
})

describe('staging limits', () => {
  const bigPdf = (name: string) =>
    new File([new Uint8Array(MAX_ATTACHMENT_BYTES)], name, {
      type: 'application/pdf',
    })

  it('caps the total size against what is already staged', async () => {
    const first = await stageAttachments([bigPdf('a.pdf'), bigPdf('b.pdf')], [])
    expect(first.staged).toHaveLength(2)
    // 2 x 25 MB staged: a third 25 MB file would pass 64 MB.
    const third = await stageAttachments([bigPdf('c.pdf')], first.staged)
    expect(third.staged).toEqual([])
    expect(third.errors[0]?.code).toBe('too_large')
  })

  it('validates overlapping adds against each other', async () => {
    let list: StagedAttachment[] = []
    const stager = createAttachmentStager({
      current: () => list,
      commit: (next) => {
        list = next
      },
    })
    const batch = (prefix: string) =>
      Array.from(
        { length: 6 },
        (_, index) =>
          new File([`${prefix}${index}`], `${prefix}${index}.txt`, {
            type: 'text/plain',
          }),
      )
    const [first, second] = await Promise.all([
      stager.add(batch('a')),
      stager.add(batch('b')),
    ])
    expect(first.staged).toHaveLength(6)
    expect(second.staged).toHaveLength(4)
    expect(second.errors[0]?.code).toBe('too_many')
    expect(list).toHaveLength(10)
    expect(attachmentSendError(list)).toBeNull()
  })

  it('refuses to send a list over the limits', () => {
    const item = (size: number): StagedAttachment => ({
      id: crypto.randomUUID(),
      kind: 'file',
      mediaType: 'text/plain',
      name: 'x.txt',
      size,
      payload: {
        kind: 'file',
        mediaType: 'text/plain',
        name: 'x.txt',
        dataUrl: 'data:text/plain;base64,',
      },
    })
    expect(
      attachmentSendError(Array.from({ length: 11 }, () => item(1))),
    ).toContain('At most 10')
    expect(
      attachmentSendError([item(40 * 1024 * 1024), item(30 * 1024 * 1024)]),
    ).toContain('64 MB')
    expect(attachmentSendError([item(1)])).toBeNull()
  })

  it('clamps over-long file names and keeps the extension', async () => {
    const long = `${'a'.repeat(400)}.pdf`
    const clamped = clampAttachmentName(long)
    expect(clamped.length).toBeLessThanOrEqual(255)
    expect(clamped.endsWith('….pdf')).toBe(true)
    expect(clampAttachmentName('short.pdf')).toBe('short.pdf')
    const staged = await stageAttachment(
      new File(['x'], `${'b'.repeat(300)}.txt`, { type: 'text/plain' }),
    )
    if (!staged.ok) throw new Error(staged.error.message)
    expect(staged.attachments[0]?.name.length).toBeLessThanOrEqual(255)
    expect(
      toFilePart(staged.attachments[0]).filename?.length,
    ).toBeLessThanOrEqual(255)
  })
})

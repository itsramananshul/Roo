/**
 * @license
 * Copyright 2026 Roo contributors
 */

import { describe, expect, it } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { resolveReadableDocumentPath } from '@roo/browser-mcp/documents/read-policy'
import { createBrowserOutputFileAccess } from '@roo/browser-mcp/output-file'
import {
  formatAttachmentsForPrompt,
  prepareAttachments,
  scopeDocumentReads,
} from '../../src/agent/attachments'
import { isAttachedFile } from '../../src/lib/page-access/attached-files'

const toBase64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64')

/** A valid BMP header with the given dimensions, no pixel data needed. */
function bmpHeader(width: number, height: number): Uint8Array {
  const bytes = new Uint8Array(54)
  const view = new DataView(bytes.buffer)
  bytes.set([0x42, 0x4d])
  view.setUint32(2, 54, true)
  view.setUint32(10, 54, true)
  view.setUint32(14, 40, true)
  view.setInt32(18, width, true)
  view.setInt32(22, height, true)
  view.setUint16(26, 1, true)
  view.setUint16(28, 24, true)
  return bytes
}

/** A minimal one-page PDF with a Helvetica text layer, built by hand with a correct xref. */
function textPdf(text: string): Uint8Array {
  const stream = `BT /F1 12 Tf 50 700 Td (${text}) Tj ET`
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ]
  let body = '%PDF-1.4\n'
  const offsets: number[] = []
  for (const [index, object] of objects.entries()) {
    offsets.push(body.length)
    body += `${index + 1} 0 obj\n${object}\nendobj\n`
  }
  const xref = body.length
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`
  for (const offset of offsets)
    body += `${String(offset).padStart(10, '0')} 00000 n \n`
  body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`
  return new TextEncoder().encode(body)
}

function renderTextPng(text: string): Uint8Array {
  const dir = mkdtempSync(join(tmpdir(), 'roo-attachments-test-'))
  try {
    const out = join(dir, 'text.png')
    execFileSync('osascript', [
      '-l',
      'JavaScript',
      '-e',
      `ObjC.import('AppKit');
function run(argv) {
  const rep = $.NSBitmapImageRep.alloc.initWithBitmapDataPlanesPixelsWidePixelsHighBitsPerSampleSamplesPerPixelHasAlphaIsPlanarColorSpaceNameBytesPerRowBitsPerPixel(null, 900, 200, 8, 4, true, false, $.NSDeviceRGBColorSpace, 0, 0);
  $.NSGraphicsContext.saveGraphicsState;
  $.NSGraphicsContext.setCurrentContext($.NSGraphicsContext.graphicsContextWithBitmapImageRep(rep));
  $.NSColor.whiteColor.setFill;
  $.NSRectFill($.NSMakeRect(0, 0, 900, 200));
  $(argv[1]).drawAtPointWithAttributes($.NSMakePoint(30, 80), $.NSDictionary.dictionaryWithObjectsForKeys($([$.NSFont.systemFontOfSize(48), $.NSColor.blackColor]), $([$.NSFontAttributeName, $.NSForegroundColorAttributeName])));
  $.NSGraphicsContext.restoreGraphicsState;
  rep.representationUsingTypeProperties($.NSBitmapImageFileTypePNG, $({})).writeToFileAtomically(argv[0], true);
}`,
      out,
      text,
    ])
    return new Uint8Array(readFileSync(out))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

describe('scopeDocumentReads', () => {
  it('reads files in a working folder given with ~', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'roo-home-folder-'))
    try {
      writeFileSync(join(dir, 'notes.txt'), 'notes')
      const access = createBrowserOutputFileAccess()
      scopeDocumentReads(access, {
        readOnly: false,
        workspaceDir: `~/${relative(homedir(), dir)}`,
      })
      expect(
        await resolveReadableDocumentPath('notes.txt', access),
      ).toMatchObject({ root: 'workspace' })
    } finally {
      rmSync(dir, { recursive: true })
    }
  })
})

describe('prepareAttachments', () => {
  it('remembers what was attached, so uploading it needs no question', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'attached-'))
    try {
      const path = join(dir, 'cv.md')
      writeFileSync(path, '# My CV')
      const outputFileAccess = createBrowserOutputFileAccess()
      expect(await isAttachedFile(outputFileAccess, path)).toBe(false)
      await prepareAttachments(
        [
          {
            name: 'cv.md',
            mediaType: 'text/markdown',
            data: toBase64(new TextEncoder().encode('# My CV')),
          },
        ],
        { imagesSupported: true, outputFileAccess },
      )
      expect(await isAttachedFile(outputFileAccess, path)).toBe(true)
      expect(await isAttachedFile(createBrowserOutputFileAccess(), path)).toBe(
        false,
      )
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('keeps images as images for a vision model and folds documents into text', async () => {
    const pdf = textPdf('Quarterly revenue grew twelve percent.')
    const prepared = await prepareAttachments(
      [
        {
          name: 'chart.png',
          mediaType: 'image/png',
          data: 'data:image/png;base64,iVBORw0KGgo=',
        },
        {
          name: 'report.pdf',
          mediaType: 'application/pdf',
          data: toBase64(pdf),
        },
        {
          name: 'notes.md',
          mediaType: '',
          data: `data:text/markdown;base64,${toBase64(new TextEncoder().encode('# Notes'))}`,
        },
      ],
      { imagesSupported: true },
    )

    expect(prepared.images).toEqual([
      {
        name: 'chart.png',
        mediaType: 'image/png',
        dataUrl: 'data:image/png;base64,iVBORw0KGgo=',
      },
    ])
    expect(prepared.documents.map((doc) => doc.name)).toEqual([
      'report.pdf',
      'notes.md',
    ])
    const prompt = formatAttachmentsForPrompt(prepared)
    expect(prompt).toContain(
      '<attachment name="report.pdf" type="application/pdf" format="pdf" pages="1">',
    )
    expect(prompt).toContain('Quarterly revenue grew twelve percent.')
    expect(prompt).toContain('# Notes')
  })

  it('says the format could not be shown, not that the model cannot see images', async () => {
    // OCR is not available outside macOS and Windows; this test needs none.
    const platform = process.platform
    Object.defineProperty(process, 'platform', {
      value: 'linux',
      configurable: true,
    })
    try {
      const prepared = await prepareAttachments(
        [
          {
            name: 'photo.bmp',
            mediaType: 'image/bmp',
            data: toBase64(bmpHeader(200, 100)),
          },
        ],
        { imagesSupported: true },
      )
      expect(prepared.images).toEqual([])
      const [document] = prepared.documents
      expect(document?.text).toContain('[Image, 200x100 px.')
      expect(document?.text).toContain('PNG or JPEG')
      expect(document?.text).not.toContain('cannot see images')
    } finally {
      Object.defineProperty(process, 'platform', {
        value: platform,
        configurable: true,
      })
    }
  })

  it('reports unreadable files instead of dropping them', async () => {
    const prepared = await prepareAttachments(
      [
        {
          name: 'archive.zip',
          mediaType: 'application/zip',
          data: toBase64(new Uint8Array([0x50, 0x4b, 3, 4, 0, 0])),
        },
      ],
      { imagesSupported: true },
    )
    expect(prepared.skipped).toEqual([
      {
        name: 'archive.zip',
        mediaType: 'application/zip',
        reason: 'this file type (application/zip) cannot be read',
      },
    ])
    expect(formatAttachmentsForPrompt(prepared)).toContain(
      'unreadable="this file type (application/zip) cannot be read"',
    )
  })

  it('inlines part of a long document and saves the rest for paging', async () => {
    const rooDir = mkdtempSync(join(tmpdir(), 'roo-attachments-dir-'))
    const previous = process.env.ROO_DIR
    process.env.ROO_DIR = rooDir
    try {
      const big = 'x'.repeat(60_000)
      const access = createBrowserOutputFileAccess()
      const prepared = await prepareAttachments(
        [
          {
            name: 'big.txt',
            mediaType: 'text/plain',
            data: toBase64(new TextEncoder().encode(big)),
          },
        ],
        { imagesSupported: true, outputFileAccess: access },
      )
      const [document] = prepared.documents
      expect(document?.text.length).toBe(50_000)
      expect(document?.details.shown).toBe('first 50000 of 60000 characters')
      const path = document?.details.full_text as string
      expect(readFileSync(path, 'utf-8')).toBe(big)
      // The agent session may open the saved file with document_read.
      expect(access.paths.has(path)).toBe(true)
      expect(document?.details.more).toContain(
        'read the full_text file with document_read from offset 1',
      )
      expect(formatAttachmentsForPrompt(prepared)).toContain('full_text=')
    } finally {
      if (previous === undefined) delete process.env.ROO_DIR
      else process.env.ROO_DIR = previous
      rmSync(rooDir, { recursive: true, force: true })
    }
  })

  it('never drops a document because earlier ones filled the prompt', async () => {
    const rooDir = mkdtempSync(join(tmpdir(), 'roo-attachments-dir-'))
    const previous = process.env.ROO_DIR
    process.env.ROO_DIR = rooDir
    try {
      const file = (name: string) => ({
        name,
        mediaType: 'text/plain',
        data: toBase64(new TextEncoder().encode('y'.repeat(50_000))),
      })
      const prepared = await prepareAttachments(
        [file('a.txt'), file('b.txt'), file('c.txt'), file('d.txt')],
        { imagesSupported: true },
      )
      expect(prepared.skipped).toEqual([])
      expect(prepared.documents.map((d) => d.name)).toEqual([
        'a.txt',
        'b.txt',
        'c.txt',
        'd.txt',
      ])
      const last = prepared.documents[3]
      expect(last?.text).toContain('Not inlined')
      expect(readFileSync(last?.details.full_text as string, 'utf-8')).toBe(
        'y'.repeat(50_000),
      )
    } finally {
      if (previous === undefined) delete process.env.ROO_DIR
      else process.env.ROO_DIR = previous
      rmSync(rooDir, { recursive: true, force: true })
    }
  })

  it.if(process.platform === 'darwin')(
    'gives a text-only model the OCR text and dimensions of an image',
    async () => {
      const png = renderTextPng('Gate B12 boards at 14:05')
      const prepared = await prepareAttachments(
        [
          {
            name: 'ticket.png',
            mediaType: 'image/png',
            data: `data:image/png;base64,${toBase64(png)}`,
          },
        ],
        { imagesSupported: false },
      )
      expect(prepared.images).toEqual([])
      const [document] = prepared.documents
      expect(document?.details).toEqual({
        format: 'image',
        dimensions: '900x200',
        ocr: 'used',
      })
      expect(document?.text).toContain('[Image, 900x200 px.')
      expect(document?.text).toContain('Gate B12 boards at 14:05')
    },
    60_000,
  )
})

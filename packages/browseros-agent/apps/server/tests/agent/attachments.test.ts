/**
 * @license
 * Copyright 2025 BrowserOS
 */

import { describe, expect, it } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  formatAttachmentsForPrompt,
  prepareAttachments,
} from '../../src/agent/attachments'

const toBase64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64')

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

describe('prepareAttachments', () => {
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

  it('caps each document so one file cannot flood the prompt', async () => {
    const big = 'x'.repeat(60_000)
    const prepared = await prepareAttachments(
      [
        {
          name: 'big.txt',
          mediaType: 'text/plain',
          data: toBase64(new TextEncoder().encode(big)),
        },
      ],
      { imagesSupported: true },
    )
    expect(prepared.documents[0]?.text.length).toBe(50_000)
    expect(prepared.documents[0]?.details.truncated).toBe(
      'first 50000 of 60000 characters',
    )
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

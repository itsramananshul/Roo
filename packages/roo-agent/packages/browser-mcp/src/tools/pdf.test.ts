import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { BrowserSession } from '@roo/browser-core/core/session'
import { PDFDocument, StandardFonts } from 'pdf-lib'
import { executeTool, type ToolResult } from './framework'
import { pdf } from './pdf'

async function samplePdf(lines: string[]): Promise<Uint8Array> {
  const document = await PDFDocument.create()
  const font = await document.embedFont(StandardFonts.Helvetica)
  const page = document.addPage([600, 800])
  lines.forEach((line, index) => {
    page.drawText(line, { x: 40, y: 760 - index * 18, size: 12, font })
  })
  return await document.save()
}

function fakeBrowser(pageBytes: Uint8Array, printed: Uint8Array) {
  let printCalls = 0
  const pageSession = {
    Page: {
      printToPDF: async () => {
        printCalls += 1
        return { data: Buffer.from(printed).toString('base64') }
      },
    },
    Runtime: {
      evaluate: async () => ({
        result: {
          value: {
            ok: true,
            status: 200,
            contentType: 'application/pdf',
            size: pageBytes.byteLength,
            base64: Buffer.from(pageBytes).toString('base64'),
            finalUrl: 'http://app.test/plain.pdf',
          },
        },
      }),
    },
  }
  const session = {
    pages: {
      getSession: async () => ({ session: pageSession }),
      refresh: async () => ({ url: 'http://app.test/plain.pdf' }),
      getInfo: () => ({ url: 'http://app.test/plain.pdf' }),
    },
  } as unknown as BrowserSession
  return { session, printCalls: () => printCalls }
}

function textOf(result: ToolResult): string {
  return result.content
    .map((item) => ('text' in item ? item.text : ''))
    .join('\n')
}

let rooDir = ''
let previousDir: string | undefined
beforeEach(() => {
  previousDir = process.env.ROO_DIR
  rooDir = mkdtempSync(join(tmpdir(), 'pdf-tool-test-'))
  process.env.ROO_DIR = rooDir
})
afterEach(() => {
  if (previousDir === undefined) delete process.env.ROO_DIR
  else process.env.ROO_DIR = previousDir
  rmSync(rooDir, { recursive: true, force: true })
})

describe('pdf', () => {
  it('saves the original file when the tab itself shows a PDF', async () => {
    const original = await samplePdf([
      'Payslip November 2026 for Ada Lovelace',
      'Page two of the payslip',
    ])
    const printed = await samplePdf(['1 plain.pdf 1 / 1 100%'])
    const browser = fakeBrowser(original, printed)
    const result = await executeTool(
      pdf,
      { page: 4 },
      { session: browser.session },
    )
    expect(result.isError).toBeFalsy()
    const path = (result.structuredContent as { path: string }).path
    expect(readFileSync(path).equals(Buffer.from(original))).toBe(true)
    expect(browser.printCalls()).toBe(0)
    expect(textOf(result)).toContain(`Saved page 4 as PDF`)
  })

  it('still prints a page that is not itself a PDF', async () => {
    const html = new TextEncoder().encode('<!doctype html><h1>Hello</h1>')
    const printed = await samplePdf(['Hello'])
    const browser = fakeBrowser(html, printed)
    const result = await executeTool(
      pdf,
      { page: 4 },
      { session: browser.session },
    )
    expect(result.isError).toBeFalsy()
    const path = (result.structuredContent as { path: string }).path
    expect(readFileSync(path).equals(Buffer.from(printed))).toBe(true)
    expect(browser.printCalls()).toBe(1)
  })
})

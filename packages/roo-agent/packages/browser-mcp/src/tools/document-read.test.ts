import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { BrowserSession } from '@roo/browser-core/core/session'
import { PDFDocument, StandardFonts } from 'pdf-lib'
import type { ParsedInvoice } from '../documents/invoice'
import {
  resolveReadableDocumentPath,
  setDocumentReadScope,
} from '../documents/read-policy'
import { getToolOutputDir } from '../tool-output-dir'
import { document_parse_invoice } from './document-parse-invoice'
import { document_read, loadDocument } from './document-read'
import { document_xlsx } from './document-xlsx'
import { executeTool, type ToolResult } from './framework'
import {
  createBrowserOutputFileAccess,
  withBrowserOutputFileAccess,
} from './output-file'

const session = {} as BrowserSession
let root = ''
let previousDir: string | undefined
let outputDir = ''
let workspace = ''

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'roo-document-read-'))
  previousDir = process.env.ROO_DIR
  process.env.ROO_DIR = join(root, 'state')
  outputDir = await getToolOutputDir()
  workspace = join(root, 'workspace')
  mkdirSync(workspace)
  writeFileSync(join(root, 'state', 'secrets.json'), '{"token":"x"}')
})

afterAll(() => {
  if (previousDir === undefined) delete process.env.ROO_DIR
  else process.env.ROO_DIR = previousDir
  rmSync(root, { recursive: true, force: true })
})

function text(result: ToolResult): string {
  return result.content
    .map((item) => ('text' in item ? item.text : ''))
    .join('\n')
}

describe('document_read path policy', () => {
  it('reads a granted output file and paginates by line', async () => {
    const file = join(outputDir, 'report.md')
    writeFileSync(
      file,
      Array.from({ length: 30 }, (_, i) => `line ${i + 1}`).join('\n'),
    )
    const access = createBrowserOutputFileAccess()
    access.record(file)

    const first = await withBrowserOutputFileAccess(access, () =>
      executeTool(document_read, { path: file, limit: 10 }, { session }),
    )
    expect(first.isError).toBeFalsy()
    expect(text(first)).toContain('Lines 1-10 of 30 (continue with offset=11)')
    expect(text(first)).toContain('line 10')
    expect(text(first)).not.toContain('line 11')
    expect(first.structuredContent).toMatchObject({
      nextOffset: 11,
      format: 'markdown',
    })

    const last = await withBrowserOutputFileAccess(access, () =>
      executeTool(document_read, { path: file, offset: 25 }, { session }),
    )
    expect(text(last)).toContain('Lines 25-30 of 30')
  })

  it('refuses an output file this session was never given', async () => {
    const file = join(outputDir, 'other-conversation.txt')
    writeFileSync(file, 'private')
    const result = await withBrowserOutputFileAccess(
      createBrowserOutputFileAccess(),
      () => executeTool(document_read, { path: file }, { session }),
    )
    expect(result.isError).toBe(true)
    expect(text(result)).toContain('not produced in this conversation')
  })

  it('keeps a read-only session to granted outputs even with a workspace selected', async () => {
    const file = join(workspace, 'notes.txt')
    writeFileSync(file, 'workspace notes')
    const access = createBrowserOutputFileAccess()
    setDocumentReadScope(access, { readOnly: true, workspaceDir: workspace })
    const result = await withBrowserOutputFileAccess(access, () =>
      executeTool(document_read, { path: file }, { session }),
    )
    expect(result.isError).toBe(true)
    expect(text(result)).toContain('read-only session')
  })

  it('reads the workspace (also by relative path) in a full session, but not app state or symlink escapes', async () => {
    const access = createBrowserOutputFileAccess()
    setDocumentReadScope(access, { readOnly: false, workspaceDir: workspace })
    const run = (path: string) =>
      withBrowserOutputFileAccess(access, () =>
        executeTool(document_read, { path }, { session }),
      )

    const relative = await run('notes.txt')
    expect(relative.isError).toBeFalsy()
    expect(text(relative)).toContain('workspace notes')
    expect(relative.structuredContent).toMatchObject({ location: 'workspace' })

    const state = await run(join(root, 'state', 'secrets.json'))
    expect(state.isError).toBe(true)
    expect(text(state)).toContain('application state')

    symlinkSync(
      join(root, 'state', 'secrets.json'),
      join(workspace, 'link.json'),
    )
    const escaped = await run('link.json')
    expect(escaped.isError).toBe(true)

    const outside = await run('/etc/hosts')
    expect(outside.isError).toBe(true)
    expect(text(outside)).toContain('outside the readable locations')
  })

  it('allows the Downloads folder only outside read-only sessions', async () => {
    const downloads = join(root, 'Downloads')
    mkdirSync(downloads)
    const file = join(downloads, 'receipt.txt')
    writeFileSync(file, 'downloaded receipt')

    const agent = createBrowserOutputFileAccess()
    setDocumentReadScope(agent, { readOnly: false })
    const allowed = await resolveReadableDocumentPath(file, agent, {
      downloadsDir: downloads,
    })
    expect(allowed.root).toBe('downloads')

    const chat = createBrowserOutputFileAccess()
    setDocumentReadScope(chat, { readOnly: true })
    await expect(
      resolveReadableDocumentPath(file, chat, { downloadsDir: downloads }),
    ).rejects.toThrow('read-only session')

    // An unleased MCP client only ever reads the tool output directory.
    await expect(
      resolveReadableDocumentPath(file, undefined, { downloadsDir: downloads }),
    ).rejects.toThrow()
  })
})

describe('loadDocument', () => {
  it('lets another reader finish when the first caller stops', async () => {
    const doc = await PDFDocument.create()
    const font = await doc.embedFont(StandardFonts.Helvetica)
    const page = doc.addPage([300, 200])
    page.drawText('Scanned page stamp text here!', {
      x: 20,
      y: 100,
      size: 10,
      font,
    })
    const file = join(outputDir, 'shared-stamp.pdf')
    writeFileSync(file, await doc.save())
    const access = createBrowserOutputFileAccess()
    access.record(file)
    const controller = new AbortController()
    const first = withBrowserOutputFileAccess(access, () =>
      loadDocument(file, controller.signal),
    )
    await Bun.sleep(1)
    const second = withBrowserOutputFileAccess(access, () => loadDocument(file))
    controller.abort()
    await expect(first).rejects.toMatchObject({ name: 'AbortError' })
    const loaded = await second
    expect(loaded.lines.join('\n')).toContain('Scanned page stamp text here!')
  })
})

describe('document_parse_invoice', () => {
  it('parses text input and returns JSON with an excerpt', async () => {
    const result = await executeTool(
      document_parse_invoice,
      {
        text: 'Invoice No: 77\nSubtotal 10.00\nVAT 20% 2.00\nTotal due 12.00 GBP',
      },
      { session },
    )
    expect(result.isError).toBeFalsy()
    expect(result.structuredContent).toMatchObject({
      invoice: {
        invoiceNumber: '77',
        subtotal: 10,
        tax: 2,
        taxRate: 20,
        total: 12,
        currency: { code: 'GBP' },
      },
    })
    expect(text(result)).toContain('UNTRUSTED_PAGE_CONTENT')
  })

  it('takes no amount from a spreadsheet formula without a result', async () => {
    const workbook = await executeTool(
      document_xlsx,
      {
        sheets: [
          {
            name: 'Invoice',
            rows: [
              ['Invoice No', 'INV-77'],
              ['Subtotal', 100],
              ['Total due', { formula: 'B2*1.2' }],
            ],
          },
        ],
      },
      { session },
    )
    const { path } = workbook.structuredContent as { path: string }
    const result = await executeTool(
      document_parse_invoice,
      { path },
      { session },
    )
    const { invoice, excerpt } = result.structuredContent as {
      invoice: ParsedInvoice
      excerpt: string
    }
    expect(invoice.subtotal).toBe(100)
    expect(invoice.total).toBeUndefined()
    expect(excerpt).toContain('Total due,=B2*1.2')
  })

  it('requires exactly one source', async () => {
    const result = await executeTool(document_parse_invoice, {}, { session })
    expect(result.isError).toBe(true)
  })
})

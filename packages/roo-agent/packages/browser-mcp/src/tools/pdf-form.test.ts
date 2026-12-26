import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { BrowserSession } from '@roo/browser-core/core/session'
import { PDFDocument } from 'pdf-lib'
import { setDocumentReadScope } from '../documents/read-policy'
import { executeTool as executeToolRaw, type ToolResult } from './framework'
import {
  createBrowserOutputFileAccess,
  withBrowserOutputFileAccess,
} from './output-file'
import { type PdfFieldInfo, pdf_form } from './pdf-form'

// The tools follow document_read's path policy; these fixtures live in a temp
// dir, so the tests run as an agent with that dir as its workspace.
const access = createBrowserOutputFileAccess()
const executeTool: typeof executeToolRaw = (...args) =>
  withBrowserOutputFileAccess(access, () => executeToolRaw(...args))

const session = {} as BrowserSession
let dir: string
let formPath: string
const previous = process.env.ROO_DIR

/** A small AcroForm with one field of each fillable type. */
async function createForm(path: string): Promise<void> {
  const doc = await PDFDocument.create()
  const page = doc.addPage([600, 400])
  const form = doc.getForm()
  const name = form.createTextField('applicant.name')
  name.setText('Prefilled')
  name.addToPage(page, { x: 50, y: 330, width: 200, height: 24 })
  const agree = form.createCheckBox('agree')
  agree.addToPage(page, { x: 50, y: 290, width: 16, height: 16 })
  const country = form.createDropdown('country')
  country.addOptions(['Canada', 'France', 'Japan'])
  country.addToPage(page, { x: 50, y: 250, width: 200, height: 24 })
  const plan = form.createRadioGroup('plan')
  plan.addOptionToPage('basic', page, { x: 50, y: 210, width: 16, height: 16 })
  plan.addOptionToPage('pro', page, { x: 80, y: 210, width: 16, height: 16 })
  const locked = form.createTextField('locked')
  locked.setText('fixed')
  locked.enableReadOnly()
  locked.addToPage(page, { x: 50, y: 170, width: 200, height: 24 })
  writeFileSync(path, await doc.save())
}

function textOf(result: ToolResult): string {
  return result.content
    .map((item) => ('text' in item ? item.text : ''))
    .join('\n')
}

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'pdf-form-'))
  setDocumentReadScope(access, { readOnly: false, workspaceDir: dir })
  process.env.ROO_DIR = join(dir, 'state')
  formPath = join(dir, 'application.pdf')
  await createForm(formPath)
})
afterAll(() => {
  if (previous === undefined) delete process.env.ROO_DIR
  else process.env.ROO_DIR = previous
  rmSync(dir, { recursive: true, force: true })
})

describe('pdf_form', () => {
  it('inspects field names, types, options and values', async () => {
    const result = await executeTool(
      pdf_form,
      { action: 'inspect', path: formPath },
      { session },
    )
    expect(result.isError).toBeFalsy()
    const fields = (result.structuredContent as { fields: PdfFieldInfo[] })
      .fields
    const byName = Object.fromEntries(
      fields.map((field) => [field.name, field]),
    )
    expect(byName['applicant.name']).toMatchObject({
      type: 'text',
      value: 'Prefilled',
    })
    expect(byName.agree).toMatchObject({ type: 'checkbox', value: false })
    expect(byName.country).toMatchObject({
      type: 'dropdown',
      options: ['Canada', 'France', 'Japan'],
      value: [],
    })
    expect(byName.plan).toMatchObject({
      type: 'radio',
      options: ['basic', 'pro'],
      value: null,
    })
    expect(byName.locked).toMatchObject({ readOnly: true })
    expect(textOf(result)).toContain('"country" (dropdown)')
  })

  it('fills a copy and leaves the source untouched', async () => {
    const before = readFileSync(formPath)
    const result = await executeTool(
      pdf_form,
      {
        action: 'fill',
        path: formPath,
        values: {
          'applicant.name': 'Ada Lovelace',
          agree: true,
          country: 'Japan',
          plan: 'pro',
        },
      },
      { session },
    )
    expect(result.isError).toBeFalsy()
    const out = (result.structuredContent as { path: string }).path
    expect(out.endsWith('application-filled.pdf')).toBe(true)
    expect(readFileSync(formPath).equals(before)).toBe(true)

    const filled = await executeTool(
      pdf_form,
      { action: 'inspect', path: out },
      { session },
    )
    const fields = (filled.structuredContent as { fields: PdfFieldInfo[] })
      .fields
    const values = Object.fromEntries(
      fields.map((field) => [field.name, field.value]),
    )
    expect(values).toMatchObject({
      'applicant.name': 'Ada Lovelace',
      agree: true,
      country: ['Japan'],
      plan: 'pro',
    })
  })

  it('flattens so no editable fields remain', async () => {
    const result = await executeTool(
      pdf_form,
      {
        action: 'fill',
        path: formPath,
        values: { 'applicant.name': 'Flat' },
        flatten: true,
        filename: 'flat',
      },
      { session },
    )
    const out = (result.structuredContent as { path: string }).path
    const doc = await PDFDocument.load(readFileSync(out))
    expect(doc.getForm().getFields()).toHaveLength(0)
  })

  it('reports every invalid value and writes nothing', async () => {
    const result = await executeTool(
      pdf_form,
      {
        action: 'fill',
        path: formPath,
        values: { nope: 'x', country: 'Mars', locked: 'y' },
      },
      { session },
    )
    expect(result.isError).toBe(true)
    const text = textOf(result)
    expect(text).toContain('No field named "nope"')
    expect(text).toContain('"Mars"')
    expect(text).toContain('"locked" is read-only')
  })

  it('refuses a checkbox value it does not understand instead of unticking', async () => {
    const fill = (agree: string) =>
      executeTool(
        pdf_form,
        { action: 'fill', path: formPath, values: { agree } },
        { session },
      )
    const unclear = await fill('I agree')
    expect(unclear.isError).toBe(true)
    expect(textOf(unclear)).toContain('use true or false')
    expect((await fill('Yes')).isError).toBeFalsy()
    expect((await fill('Off')).isError).toBeFalsy()
  })

  it('rejects relative paths and non-PDF files', async () => {
    const relative = await executeTool(
      pdf_form,
      { action: 'inspect', path: 'form.pdf' },
      { session },
    )
    expect(relative.isError).toBe(true)
    const notPdf = join(dir, 'note.pdf')
    writeFileSync(notPdf, 'hello')
    const bad = await executeTool(
      pdf_form,
      { action: 'inspect', path: notPdf },
      { session },
    )
    expect(bad.isError).toBe(true)
    expect(textOf(bad)).toContain('Not a readable PDF')
  })
})

import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { BrowserSession } from '@roo/browser-core/core/session'
import { PDFDict, PDFDocument, PDFHexString, PDFName, PDFString } from 'pdf-lib'
import { readPdfTextLayer } from '../documents/pdf'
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

  it('flattens a form with an unsigned signature field that has no appearance', async () => {
    const doc = await PDFDocument.create()
    const page = doc.addPage([600, 400])
    const form = doc.getForm()
    const name = form.createTextField('Name')
    name.setText('Ada')
    name.addToPage(page, { x: 50, y: 330, width: 200, height: 24 })
    const widget = doc.context.obj({
      Type: PDFName.of('Annot'),
      Subtype: PDFName.of('Widget'),
      FT: PDFName.of('Sig'),
      T: PDFString.of('Signature'),
      Rect: [50, 200, 250, 240],
    })
    const ref = doc.context.register(widget)
    page.node.addAnnot(ref)
    ;(
      form as unknown as { acroForm: { addField(field: unknown): void } }
    ).acroForm.addField(ref)
    const sigPath = join(dir, 'sig.pdf')
    writeFileSync(sigPath, await doc.save())

    const result = await executeTool(
      pdf_form,
      {
        action: 'fill',
        path: sigPath,
        values: { Name: 'Ada' },
        flatten: true,
        filename: 'sig-flat',
      },
      { session },
    )
    expect(result.isError).toBeFalsy()
    const out = (result.structuredContent as { path: string }).path
    const loaded = await PDFDocument.load(readFileSync(out))
    expect(loaded.getForm().getFields()).toHaveLength(0)
  })

  it('keeps a prefilled value without an appearance visible after flattening', async () => {
    const doc = await PDFDocument.create()
    const page = doc.addPage([600, 400])
    const form = doc.getForm()
    const name = form.createTextField('Name')
    name.addToPage(page, { x: 50, y: 330, width: 200, height: 24 })
    const prefilled = doc.context.obj({
      Type: PDFName.of('Annot'),
      Subtype: PDFName.of('Widget'),
      FT: PDFName.of('Tx'),
      T: PDFString.of('Prefilled'),
      V: PDFHexString.fromText('Visible note'),
      DA: PDFString.of('/Helv 12 Tf 0 g'),
      Rect: [50, 280, 250, 310],
    })
    const ref = doc.context.register(prefilled)
    page.node.addAnnot(ref)
    ;(
      form as unknown as { acroForm: { addField(field: unknown): void } }
    ).acroForm.addField(ref)
    const source = join(dir, 'prefilled.pdf')
    writeFileSync(source, await doc.save({ updateFieldAppearances: false }))

    const result = await executeTool(
      pdf_form,
      {
        action: 'fill',
        path: source,
        values: { Name: 'Ada' },
        flatten: true,
        filename: 'prefilled-flat',
      },
      { session },
    )
    expect(result.isError).toBeFalsy()
    const out = (result.structuredContent as { path: string }).path
    const layer = await readPdfTextLayer(readFileSync(out), {
      maxStampedScans: 0,
    })
    expect(layer.pages.join('\n')).toContain('Visible note')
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

  it('reads and fills a Yes/No pair of boxes that share one name', async () => {
    const doc = await PDFDocument.create()
    const page = doc.addPage([600, 400])
    const box = doc.getForm().createCheckBox('US citizen')
    box.addToPage(page, { x: 50, y: 300, width: 15, height: 15 })
    box.addToPage(page, { x: 150, y: 300, width: 15, height: 15 })
    // pdf-lib calls every box "Yes"; official forms name the second one "No".
    const looks = box.acroField.getWidgets()[1]?.getAppearances()
    for (const look of [looks?.normal, looks?.down]) {
      const drawn = look instanceof PDFDict && look.get(PDFName.of('Yes'))
      if (!(look instanceof PDFDict) || !drawn) throw new Error('no look')
      look.delete(PDFName.of('Yes'))
      look.set(PDFName.of('No'), drawn)
    }
    const path = join(dir, 'pair.pdf')
    writeFileSync(path, await doc.save())

    const fill = (from: string, value: string | boolean, flatten = false) =>
      executeTool(
        pdf_form,
        {
          action: 'fill',
          path: from,
          values: { 'US citizen': value },
          flatten,
        },
        { session },
      )
    const inspect = async (file: string) => {
      const result = await executeTool(
        pdf_form,
        { action: 'inspect', path: file },
        { session },
      )
      return (result.structuredContent as { fields: PdfFieldInfo[] }).fields[0]
    }
    const states = async (file: string) =>
      (await PDFDocument.load(readFileSync(file)))
        .getForm()
        .getCheckBox('US citizen')
        .acroField.getWidgets()
        .map((widget) => String(widget.getAppearanceState()))
    const pathOf = (result: ToolResult) =>
      (result.structuredContent as { path: string }).path

    expect(await inspect(path)).toMatchObject({
      type: 'checkbox',
      value: null,
      options: ['Yes', 'No'],
    })
    const no = pathOf(await fill(path, 'no'))
    expect(await inspect(no)).toMatchObject({ value: 'No' })
    expect(await states(no)).toEqual(['/Off', '/No'])
    const yes = pathOf(await fill(no, 'Yes'))
    expect(await inspect(yes)).toMatchObject({ value: 'Yes' })
    expect(await states(yes)).toEqual(['/Yes', '/Off'])
    expect(await states(pathOf(await fill(yes, '')))).toEqual(['/Off', '/Off'])
    expect((await fill(path, 'No', true)).isError).toBeFalsy()

    // true and false don't say which of the two boxes is meant.
    const unclear = await fill(path, false)
    expect(unclear.isError).toBe(true)
    expect(textOf(unclear)).toContain('use one of ["Yes","No"]')
  })

  it('inspects a form that has a rich text field with no value', async () => {
    const doc = await PDFDocument.create()
    const page = doc.addPage([600, 400])
    const form = doc.getForm()
    const name = form.createTextField('Name')
    name.setText('Ada')
    name.addToPage(page, { x: 50, y: 330, width: 200, height: 24 })
    const notes = form.createTextField('Notes')
    notes.addToPage(page, { x: 50, y: 290, width: 300, height: 24 })
    notes.enableRichFormatting()
    const richPath = join(dir, 'rich.pdf')
    writeFileSync(richPath, await doc.save())

    const result = await executeTool(
      pdf_form,
      { action: 'inspect', path: richPath },
      { session },
    )
    expect(result.isError).toBeFalsy()
    const fields = (result.structuredContent as { fields: PdfFieldInfo[] })
      .fields
    const byName = Object.fromEntries(
      fields.map((field) => [field.name, field]),
    )
    expect(byName.Name).toMatchObject({ type: 'text', value: 'Ada' })
    expect(byName.Notes).toMatchObject({ type: 'text', value: null })
    expect(textOf(result)).toContain('"Notes"')
  })

  it('does not print hidden form fields when flattening', async () => {
    const doc = await PDFDocument.create()
    const page = doc.addPage([600, 400])
    const form = doc.getForm()
    const name = form.createTextField('Name')
    name.setText('Ada')
    name.addToPage(page, { x: 50, y: 330, width: 200, height: 24 })
    const internal = form.createTextField('internal')
    internal.setText('SECRET HIDDEN NOTE')
    internal.addToPage(page, {
      x: 50,
      y: 280,
      width: 200,
      height: 24,
      hidden: true,
    })
    const hiddenPath = join(dir, 'hidden.pdf')
    writeFileSync(hiddenPath, await doc.save())

    const result = await executeTool(
      pdf_form,
      {
        action: 'fill',
        path: hiddenPath,
        values: { Name: 'Ada' },
        flatten: true,
        filename: 'hidden-flat',
      },
      { session },
    )
    expect(result.isError).toBeFalsy()
    const out = (result.structuredContent as { path: string }).path
    const layer = await readPdfTextLayer(new Uint8Array(readFileSync(out)), {
      maxStampedScans: 0,
    })
    const text = layer.pages[0] ?? ''
    expect(text).not.toContain('SECRET HIDDEN NOTE')
    expect(text).toContain('Ada')
  })

  it('names fields the PDF calculates itself in inspect and fill', async () => {
    const doc = await PDFDocument.create()
    const page = doc.addPage([600, 400])
    const form = doc.getForm()
    for (const [name, value, y] of [
      ['a', '1', 330],
      ['b', '2', 295],
      ['sum', '3', 260],
    ] as const) {
      const field = form.createTextField(name)
      field.setText(value)
      field.addToPage(page, { x: 50, y, width: 100, height: 24 })
    }
    const sum = form.getTextField('sum')
    sum.acroField.dict.set(
      PDFName.of('AA'),
      doc.context.obj({
        C: doc.context.obj({
          S: PDFName.of('JavaScript'),
          JS: PDFString.of('AFSimple_Calculate("SUM", new Array("a","b"));'),
        }),
      }),
    )
    form.acroForm.dict.set(PDFName.of('CO'), doc.context.obj([sum.ref]))
    const calcPath = join(dir, 'calc.pdf')
    writeFileSync(calcPath, await doc.save())

    const inspect = await executeTool(
      pdf_form,
      { action: 'inspect', path: calcPath },
      { session },
    )
    expect(inspect.isError).toBeFalsy()
    const fields = (inspect.structuredContent as { fields: PdfFieldInfo[] })
      .fields
    expect(fields.find((field) => field.name === 'sum')).toMatchObject({
      calculated: true,
    })
    expect(textOf(inspect)).toContain('calculated')
    expect(textOf(inspect)).toContain('sum')

    const fill = await executeTool(
      pdf_form,
      {
        action: 'fill',
        path: calcPath,
        values: { a: '10', b: '20' },
        filename: 'calc-filled',
      },
      { session },
    )
    expect(fill.isError).toBeFalsy()
    expect(fill.structuredContent).toMatchObject({ calculatedFields: ['sum'] })
    expect(textOf(fill)).toContain('sum')
    expect(textOf(fill)).toContain('calculat')
  })

  it('stores dropdown export values and shows their labels in inspect', async () => {
    const doc = await PDFDocument.create()
    const page = doc.addPage([600, 400])
    const form = doc.getForm()
    const options = [
      {
        value: PDFHexString.fromText('CA'),
        display: PDFHexString.fromText('California'),
      },
      {
        value: PDFHexString.fromText('NY'),
        display: PDFHexString.fromText('New York'),
      },
    ]
    const state = form.createDropdown('State')
    state.acroField.setOptions(options)
    state.addToPage(page, { x: 50, y: 300, width: 150, height: 24 })
    state.select('NY')
    const states = form.createOptionList('States')
    states.acroField.setOptions(options)
    states.addToPage(page, { x: 50, y: 220, width: 150, height: 60 })
    states.acroField.dict.set(PDFName.of('V'), PDFHexString.fromText('NY'))
    const dropPath = join(dir, 'drop.pdf')
    writeFileSync(dropPath, await doc.save())

    const inspect = await executeTool(
      pdf_form,
      { action: 'inspect', path: dropPath },
      { session },
    )
    expect(inspect.isError).toBeFalsy()
    const fields = (inspect.structuredContent as { fields: PdfFieldInfo[] })
      .fields
    const byName = Object.fromEntries(
      fields.map((field) => [field.name, field]),
    )
    expect(byName.State).toMatchObject({
      options: ['California', 'New York'],
      value: ['New York'],
    })
    expect(byName.States).toMatchObject({
      options: ['California', 'New York'],
      value: ['New York'],
    })

    const fill = await executeTool(
      pdf_form,
      {
        action: 'fill',
        path: dropPath,
        values: { State: 'California', States: 'California' },
        filename: 'drop-filled',
      },
      { session },
    )
    expect(fill.isError).toBeFalsy()
    const out = (fill.structuredContent as { path: string }).path
    const loaded = await PDFDocument.load(readFileSync(out))
    const loadedForm = loaded.getForm()
    expect(
      loadedForm
        .getDropdown('State')
        .acroField.getValues()
        .map((value) => value.decodeText()),
    ).toEqual(['CA'])
    expect(
      loadedForm
        .getOptionList('States')
        .acroField.getValues()
        .map((value) => value.decodeText()),
    ).toEqual(['CA'])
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

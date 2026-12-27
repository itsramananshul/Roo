import { afterEach, beforeEach, expect, it } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { writeNamedToolOutputFile } from './output-file'

let rooDir: string
let previousRooDir: string | undefined

beforeEach(() => {
  rooDir = mkdtempSync(join(tmpdir(), 'roo-output-file-test-'))
  previousRooDir = process.env.ROO_DIR
  process.env.ROO_DIR = rooDir
})

afterEach(() => {
  if (previousRooDir === undefined) delete process.env.ROO_DIR
  else process.env.ROO_DIR = previousRooDir
  rmSync(rooDir, { recursive: true, force: true })
})

it('keeps saving documents of one name after the numbers run out', async () => {
  const paths: string[] = []
  for (let day = 1; day <= 53; day++) {
    paths.push(
      await writeNamedToolOutputFile({
        filename: 'daily-report',
        extension: 'csv',
        content: new TextEncoder().encode(`day ${day}`),
      }),
    )
  }
  expect(basename(paths[0] ?? '')).toBe('daily-report.csv')
  expect(basename(paths[49] ?? '')).toBe('daily-report-50.csv')
  expect(basename(paths[52] ?? '')).toMatch(/^daily-report-.+\.csv$/)
  expect(new Set(paths).size).toBe(53)
  expect(paths.map((path) => readFileSync(path, 'utf8'))).toEqual(
    paths.map((_, index) => `day ${index + 1}`),
  )
})

it.each([
  ['Отчёт за год', 'Отчёт-за-год.docx'],
  ['季度报告', '季度报告.docx'],
  ['تقرير', 'تقرير.docx'],
  ['Résumé für Zoë', 'Résumé-für-Zoë.docx'],
  ['Re\u0301sume\u0301', 'Résumé.docx'],
  ['हिन्दी रिपोर्ट', 'हिन्दी-रिपोर्ट.docx'],
  ['../a\\b:c*?"<>|\u202e\0', 'a-b-c.docx'],
  ['report_v2.docx', 'report_v2.docx'],
  ['con', 'con-file.docx'],
  ['!!!', 'document.docx'],
])('names the document %p %p', async (filename, expected) => {
  const path = await writeNamedToolOutputFile({
    filename,
    extension: 'docx',
    content: new Uint8Array([1]),
  })
  expect(basename(path)).toBe(expected)
})

it('saves two documents with one very long title', async () => {
  const document = {
    filename: '季度报告'.repeat(50),
    extension: 'docx',
    content: new Uint8Array([1]),
  }
  const first = basename(await writeNamedToolOutputFile(document))
  const second = basename(await writeNamedToolOutputFile(document))
  expect(first).toMatch(/^(季度报告)+季度\.docx$/)
  expect(second).toBe(first.replace('.docx', '-2.docx'))
})

it('only removes the same extension from the suggested name', async () => {
  const document = await writeNamedToolOutputFile({
    filename: 'Minutes 24.12.2026',
    extension: 'docx',
    content: new Uint8Array([1]),
  })
  expect(basename(document)).toBe('Minutes-24-12-2026.docx')
  const deck = await writeNamedToolOutputFile({
    filename: 'Release notes v2.0.pptx',
    extension: 'pptx',
    content: new Uint8Array([1]),
  })
  expect(basename(deck)).toBe('Release-notes-v2-0.pptx')
})

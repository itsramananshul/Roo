import { afterEach, beforeEach, expect, it } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { getToolOutputDir } from '../tool-output-dir'
import {
  createBrowserOutputFileAccess,
  getToolOutputFolder,
  withBrowserOutputFileAccess,
  writeNamedToolOutputFile,
  writeTempToolOutputBinaryFile,
  writeTempToolOutputFile,
} from './output-file'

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
  ['con.10', 'con-file.10.docx'],
  ['final.', 'final.docx'],
  ['!!!', 'document.docx'],
])('names the document %p %p', async (filename, expected) => {
  const path = await writeNamedToolOutputFile({
    filename,
    extension: 'docx',
    content: new Uint8Array([1]),
  })
  expect(basename(path)).toBe(expected)
})

it.each([
  ['Report v1.2', 'Report-v1.2.csv'],
  ['Invoice 12.2026', 'Invoice-12.2026.csv'],
  ['Statement 2026.10', 'Statement-2026.10.csv'],
  ['Statement 2026.11', 'Statement-2026.11.csv'],
  ['data.2', 'data.2.csv'],
  ['report.csv', 'report.csv'],
  ['report.pdf', 'report.csv'],
])('keeps the part after a dot in %p', async (filename, expected) => {
  const path = await writeNamedToolOutputFile({
    filename,
    extension: 'csv',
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

it('saves the files of a chat with a folder of its own in there', async () => {
  let folder: string | undefined = 'chat-1'
  const access = createBrowserOutputFileAccess(() => folder)
  const save = () =>
    withBrowserOutputFileAccess(access, () =>
      writeTempToolOutputFile({
        toolName: 'read',
        extension: 'txt',
        content: 'page',
      }),
    )
  const root = await getToolOutputDir()
  const own = await save()
  expect(dirname(own)).toBe(join(root, 'chat-1'))
  expect(access.paths.has(own)).toBe(true)
  // Outside its calls, and once it has none any more, it is the shared one.
  expect(await getToolOutputFolder()).toBe(root)
  folder = undefined
  expect(dirname(await save())).toBe(root)
})

it('keeps what the user asked for out of the folder that goes with a chat', async () => {
  const access = createBrowserOutputFileAccess(() => 'chat-1')
  const root = await getToolOutputDir()
  const content = new Uint8Array([1])
  const [named, page] = await withBrowserOutputFileAccess(access, () =>
    Promise.all([
      writeNamedToolOutputFile({
        filename: 'Bill',
        extension: 'xlsx',
        content,
      }),
      writeTempToolOutputBinaryFile({
        toolName: 'pdf',
        extension: 'pdf',
        content,
        forUser: true,
      }),
    ]),
  )
  expect([dirname(named), dirname(page)]).toEqual([root, root])
  expect(access.paths.has(named)).toBe(true)
})

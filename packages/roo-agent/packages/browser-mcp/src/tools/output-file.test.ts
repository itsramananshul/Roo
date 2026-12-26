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

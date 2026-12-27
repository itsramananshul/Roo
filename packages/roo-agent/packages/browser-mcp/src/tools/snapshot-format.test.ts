import { describe, expect, it } from 'bun:test'
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { annotateControlHints, formatSnapshotResult } from './snapshot-format'

async function withRooDir<T>(run: () => Promise<T>): Promise<T> {
  const previous = process.env.ROO_DIR
  const rooDir = mkdtempSync(join(tmpdir(), 'snapshot-format-test-'))
  process.env.ROO_DIR = rooDir
  try {
    return await run()
  } finally {
    restoreRooDir(previous)
    rmSync(rooDir, { recursive: true, force: true })
  }
}

async function withOutputWriteFailure<T>(run: () => Promise<T>): Promise<T> {
  const previous = process.env.ROO_DIR
  const rooDir = mkdtempSync(join(tmpdir(), 'snapshot-format-fail-'))
  const filePath = join(rooDir, 'not-a-directory')
  writeFileSync(filePath, 'x')
  process.env.ROO_DIR = filePath
  try {
    return await run()
  } finally {
    restoreRooDir(previous)
    rmSync(rooDir, { recursive: true, force: true })
  }
}

function restoreRooDir(previous: string | undefined): void {
  if (previous === undefined) {
    delete process.env.ROO_DIR
  } else {
    process.env.ROO_DIR = previous
  }
}

describe('formatSnapshotResult', () => {
  it('returns small snapshots inline with metadata-only structured content', async () => {
    const result = await formatSnapshotResult(
      '- button "Save" [ref=e1]',
      'https://example.com/small',
    )

    expect(result.text).toContain('[UNTRUSTED_PAGE_CONTENT')
    expect(result.text).toContain('- button "Save" [ref=e1]')
    expect(result.structured).toEqual({
      contentLength: result.text.length,
      tokenEstimate: expect.any(Number),
      writtenToFile: false,
    })
    expect(result.structured).not.toHaveProperty('snapshot')
  })

  it('writes large snapshots to a file without duplicating the snapshot in structured content', async () => {
    await withRooDir(async () => {
      const firstMarker = 'first-node'
      const lastMarker = 'last-node'
      const result = await formatSnapshotResult(
        `${firstMarker}\n${'x '.repeat(23_000)}${lastMarker}`,
        'https://example.com/large',
      )
      const data = result.structured as
        | {
            contentLength: number
            tokenEstimate: number
            writtenToFile: boolean
            path: string
          }
        | undefined

      expect(data).toMatchObject({
        writtenToFile: true,
      })
      const path = data?.path
      expect(typeof path).toBe('string')
      if (typeof path !== 'string') throw new Error('expected output path')
      expect(typeof data?.tokenEstimate).toBe('number')
      expect(data?.tokenEstimate).toBeGreaterThan(15_000)
      expect(data).not.toHaveProperty('snapshot')
      expect(result.text).toContain(path)
      expect(result.text).toContain(
        'Showing the first 5000 estimated tokens inline',
      )
      expect(result.text).toContain(firstMarker)
      expect(result.text).not.toContain(lastMarker)
      expect(existsSync(path)).toBe(true)
      const savedContent = readFileSync(path, 'utf8')
      expect(savedContent).toContain(lastMarker)
      expect(data?.contentLength).toBe(savedContent.length)
    })
  })

  it('keeps save-failure structured content metadata-only', async () => {
    await withOutputWriteFailure(async () => {
      const lastMarker = 'last-node'
      const result = await formatSnapshotResult(
        `first-node\n${'x '.repeat(23_000)}${lastMarker}`,
        'https://example.com/fail',
      )

      expect(result.text).toContain('could not be saved')
      expect(result.text).not.toContain(lastMarker)
      expect(result.structured).toMatchObject({
        writtenToFile: false,
        outputWriteFailed: true,
        error: expect.any(String),
      })
      expect(result.structured).not.toHaveProperty('snapshot')
      expect(JSON.stringify(result.structured)).not.toContain(lastMarker)
    })
  })

  it('does not split an emoji at the inline cut of a large snapshot', async () => {
    await withRooDir(async () => {
      const snapshot = `${'a'.repeat(14_999)}😀${'b'.repeat(40_000)}`
      const result = await formatSnapshotResult(
        snapshot,
        'https://example.com/cut',
      )
      expect(
        new TextDecoder().decode(new TextEncoder().encode(result.text)) ===
          result.text,
      ).toBe(true)
    })
  })
})

describe('annotateControlHints', () => {
  const snapshot = [
    '- list "Basket"',
    '  - listitem "Red kettle"',
    '    - button "" [ref=e1]',
    '    - button "Remove" [ref=e2] [cursor=pointer]',
    '    - spinbutton "" [ref=e3]: "1"',
    '  - button "[ref=e1]" [disabled] [ref=e4]',
  ].join('\n')

  it('adds compact hints after the ref and keeps values at the line end', () => {
    const hinted = annotateControlHints(
      snapshot,
      new Map([
        ['e1', 'icon:search; in:Red kettle'],
        ['e2', 'in:Red kettle'],
        ['e3', 'in:Red kettle'],
      ]),
    )
    expect(hinted.split('\n')).toEqual([
      '- list "Basket"',
      '  - listitem "Red kettle"',
      '    - button "" [ref=e1] [hint="icon:search; in:Red kettle"]',
      '    - button "Remove" [ref=e2] [cursor=pointer] [hint="in:Red kettle"]',
      '    - spinbutton "" [ref=e3] [hint="in:Red kettle"]: "1"',
      '  - button "[ref=e1]" [disabled] [ref=e4]',
    ])
  })

  it('quotes page text inside hints and leaves unhinted snapshots untouched', () => {
    expect(annotateControlHints(snapshot, new Map())).toBe(snapshot)
    const hinted = annotateControlHints(
      '- button "" [ref=e9]',
      new Map([['e9', 'in:Say "hi"] [ref=e1']]),
    )
    expect(hinted).toBe(
      '- button "" [ref=e9] [hint="in:Say \\"hi\\") (ref=e1"]',
    )
  })

  it('keeps hinted lines inside the untrusted page-content wrapper', async () => {
    const result = await formatSnapshotResult(
      annotateControlHints(
        '- button "" [ref=e1]',
        new Map([['e1', 'icon:heart']]),
      ),
      'https://example.com/hints',
    )
    expect(result.text).toContain('[UNTRUSTED_PAGE_CONTENT')
    expect(result.text).toContain('- button "" [ref=e1] [hint="icon:heart"]')
  })
})

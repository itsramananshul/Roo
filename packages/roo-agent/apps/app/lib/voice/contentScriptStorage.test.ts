import { describe, expect, it } from 'bun:test'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'

const APP = resolve(import.meta.dir, '../..')

/** Every script Roo runs inside web pages. */
const CONTENT_SCRIPTS = [
  'entrypoints/content.ts',
  'entrypoints/glow.content/index.ts',
  'entrypoints/selection.content.ts',
  'entrypoints/voice-hotkey.content.ts',
]

function resolveImport(from: string, path: string): string | undefined {
  if (!path.startsWith('.') && !path.startsWith('@/')) return undefined
  const base = path.startsWith('@/')
    ? join(APP, path.slice(2))
    : resolve(dirname(from), path)
  return [`${base}.ts`, `${base}.tsx`, join(base, 'index.ts'), base].find(
    (file) => /\.tsx?$/.test(file) && existsSync(file),
  )
}

/** The script and every file of the app it loads (type imports are erased). */
function loadedFiles(entry: string): string[] {
  const seen = new Set<string>()
  const queue = [join(APP, entry)]
  for (let file = queue.pop(); file; file = queue.pop()) {
    if (seen.has(file)) continue
    seen.add(file)
    const loader = file.endsWith('x') ? 'tsx' : 'ts'
    const imports = new Bun.Transpiler({ loader }).scanImports(
      readFileSync(file, 'utf8'),
    )
    for (const { path } of imports) {
      const next = resolveImport(file, path)
      if (next) queue.push(next)
    }
  }
  return [...seen]
}

describe('content scripts', () => {
  // Defining a storage item reads it at once, and Chromium refuses session
  // storage to web pages: every page and frame logged an error.
  for (const entry of CONTENT_SCRIPTS) {
    it(`${entry} never touches session storage`, () => {
      const files = loadedFiles(entry)
      const offenders = files.filter((file) =>
        /['"]session:/.test(readFileSync(file, 'utf8')),
      )

      expect(offenders.map((file) => relative(APP, file))).toEqual([])
    })
  }
})

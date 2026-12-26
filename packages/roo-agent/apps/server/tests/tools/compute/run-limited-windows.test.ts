import { describe, expect, it } from 'bun:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runLimited } from '../../../src/tools/compute/confine'
import { directPython } from '../../../src/tools/compute/python-runtime'

const isWindows = process.platform === 'win32'

describe('runLimited on Windows', () => {
  // A console program started by a process without a console opens a console
  // window of its own. Python's Scripts\python.exe starts the real
  // interpreter that way, so the process Roo starts has to have one.
  it.if(isWindows)('gives the process a console', async () => {
    const script = `
      const { dlopen } = require('bun:ffi')
      const { symbols } = dlopen('kernel32.dll', {
        GetConsoleCP: { args: [], returns: 'u32' },
      })
      console.log(symbols.GetConsoleCP() > 0 ? 'console' : 'no console')
    `
    const result = await runLimited({
      argv: [process.execPath, '-e', script],
      cwd: tmpdir(),
      env: {},
    })
    expect(result.stdout.trim()).toBe('console')
  })

  // Bun gives a process's peak in KiB up to 1.3 and in bytes from 1.4.
  it.if(isWindows)('reports memory in bytes on every Bun version', async () => {
    const result = await runLimited({
      argv: [
        process.execPath,
        '-e',
        'globalThis.kept = Buffer.alloc(200 * 1024 * 1024, 1)',
      ],
      cwd: tmpdir(),
      env: {},
      memoryLimitBytes: 64 * 1024 * 1024,
    })
    expect(result.maxRssBytes).toBeGreaterThan(200 * 1024 * 1024)
    expect(result.maxRssBytes).toBeLessThan(2 * 1024 * 1024 * 1024)
    expect(result.memoryExceeded).toBe(true)
  })
})

describe('directPython', () => {
  // Scripts\\python.exe is a small launcher whose child is the real Python:
  // measuring it let a program use any amount of memory.
  it('starts the interpreter behind the launcher on Windows', async () => {
    const envDir = await mkdtemp(join(tmpdir(), 'direct-python-'))
    const python = join(envDir, 'Scripts', 'python.exe')
    try {
      await writeFile(
        join(envDir, 'pyvenv.cfg'),
        'home = C:\\Roo data\\cpython-3.12\r\nuv = 0.13.10\r\n',
      )
      expect(await directPython({ envDir, python }, 'win32')).toEqual({
        command: 'C:\\Roo data\\cpython-3.12\\python.exe',
        env: { __PYVENV_LAUNCHER__: python },
      })
      expect(await directPython({ envDir, python }, 'darwin')).toEqual({
        command: python,
        env: {},
      })
    } finally {
      await rm(envDir, { recursive: true, force: true })
    }
  })
})

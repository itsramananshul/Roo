import { describe, expect, it } from 'bun:test'
import { tmpdir } from 'node:os'
import { runLimited } from '../../../src/tools/compute/confine'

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
})

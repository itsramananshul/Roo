import { describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runSandboxCommand } from '../../../src/tools/sandbox/exec'

describe.if(process.platform === 'win32')('sandbox shell on Windows', () => {
  it('returns accented file names as they are', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'sandbox-accents-'))
    try {
      writeFileSync(join(cwd, 'Résumé Zoë.txt'), 'x')
      const { stdout } = await runSandboxCommand({
        command: 'dir /b',
        cwd,
        confine: false,
      })
      expect(stdout.trim()).toBe('Résumé Zoë.txt')
    } finally {
      rmSync(cwd, { recursive: true, force: true })
    }
  })
})

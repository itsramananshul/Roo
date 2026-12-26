import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { existsSync, realpathSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runCodeCheck } from '../../../src/tools/compute/checker'
import { ensureSandboxWorkspace } from '../../../src/tools/sandbox/workspace'

describe.skipIf(process.platform === 'win32')('code_check folder', () => {
  const previous = process.env.ROO_DIR
  const conversationId = 'code-check-folder'
  let stateDir: string
  let workspace: string

  beforeEach(async () => {
    stateDir = realpathSync(await mkdtemp(join(tmpdir(), 'code-check-')))
    process.env.ROO_DIR = stateDir
    workspace = await ensureSandboxWorkspace(conversationId)
  })
  afterEach(async () => {
    if (previous === undefined) delete process.env.ROO_DIR
    else process.env.ROO_DIR = previous
    await rm(stateDir, { recursive: true, force: true })
  })

  // Says where it runs, so a folder made outside shows even once it is gone.
  const check = () =>
    runCodeCheck(
      {
        language: 'javascript',
        code: 'console.log(process.cwd())',
        tests: [{ stdin: '', expected_stdout: 'nowhere' }],
      },
      { conversationId },
    )

  it('is not made outside through a link', async () => {
    const outside = join(stateDir, 'outside')
    await mkdir(outside)
    await symlink(outside, join(workspace, '.check'))
    const result = await check()
    expect(result.isError).toBe(true)
    expect(result.text).toContain('outside the selected workspace')
    expect(result.text).not.toContain('tests passed')
    expect(await readdir(outside)).toEqual([])
  })

  it('may be a link that stays in the workspace', async () => {
    await symlink('checks', join(workspace, '.check'))
    const result = await check()
    expect(result.text).toContain('0/1 tests passed')
    expect(result.text).toContain(join(workspace, 'checks'))
    expect(existsSync(join(workspace, 'checks'))).toBe(true)
    expect(await readdir(join(workspace, 'checks'))).toEqual([])
  })
})

import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import {
  createBashTool,
  shellInvocation,
} from '../../../src/tools/filesystem/bash'
import type { FilesystemToolResult } from '../../../src/tools/filesystem/utils'

let tmpDir: string
let exec: (params: Record<string, unknown>) => Promise<FilesystemToolResult>

beforeEach(async () => {
  tmpDir = join(
    tmpdir(),
    `fs-bash-test-${Date.now()}-${Math.random().toString(36).slice(2)}`,
  )
  await mkdir(tmpDir, { recursive: true })
  const tool = createBashTool(tmpDir)
  // biome-ignore lint/suspicious/noExplicitAny: test helper
  exec = (params) => (tool as any).execute(params)
})

afterEach(async () => {
  await rm(tmpDir, { recursive: true, force: true })
})

describe('filesystem_bash', () => {
  it('executes a simple command', async () => {
    const result = await exec({ command: 'echo hello' })
    expect(result.isError).toBeUndefined()
    expect(result.text.trim()).toBe('hello')
  })

  it('returns output from pwd', async () => {
    const result = await exec({ command: 'pwd' })
    expect(result.isError).toBeUndefined()
    // `pwd` may print a POSIX spelling of a Windows path (Git Bash), so the
    // unique directory name is the platform-independent assertion.
    expect(result.text.trim()).toContain(basename(tmpDir))
  })

  it('captures stderr on failure', async () => {
    const result = await exec({ command: 'ls /nonexistent_directory_xyz' })
    expect(result.isError).toBe(true)
    expect(result.text).toContain('Exit code:')
  })

  it('returns exit code for failed commands', async () => {
    const result = await exec({ command: 'exit 42' })
    expect(result.isError).toBe(true)
    expect(result.text).toContain('[Exit code: 42]')
  })

  it('handles piped commands', async () => {
    const result = await exec({ command: 'echo "a b c" | wc -w' })
    expect(result.isError).toBeUndefined()
    expect(result.text.trim()).toBe('3')
  })

  it('times out long-running commands', async () => {
    // Windows runs commands through cmd.exe, where `exec sleep` does not exist.
    // A builtin loop keeps the sleeper inside the shell process itself, so
    // killing it cannot orphan a child that still holds the temp directory.
    const longCommand =
      process.platform === 'win32'
        ? 'for /l %i in (1,1,200000000) do @rem waiting'
        : 'exec sleep 30'
    const result = await exec({ command: longCommand, timeout: 1 })
    expect(result.isError).toBe(true)
    expect(result.text).toContain('timed out')
  }, 10_000)

  it('says when a timed-out command had its output cut', async () => {
    const command =
      process.platform === 'win32'
        ? '(for /l %i in (1,1,3000) do @echo %i) & ping -n 6 127.0.0.1 >nul'
        : 'seq 1 3000; sleep 5'
    const result = await exec({ command, timeout: 1 })
    expect(result.isError).toBe(true)
    expect(result.text).toContain('timed out')
    expect(result.text).toMatch(
      /Output truncated\. Showing last 2000 of 300[01] lines/,
    )
  }, 15_000)

  it('can create files', async () => {
    await exec({ command: 'echo created> testfile.txt' })
    const content = await readFile(join(tmpDir, 'testfile.txt'), 'utf-8')
    expect(content.trim()).toBe('created')
  })

  it('handles empty output commands', async () => {
    const result = await exec({ command: 'true' })
    expect(result.isError).toBeUndefined()
    expect(result.text).toBe('(no output)')
  })

  it('handles multiline output', async () => {
    const result = await exec({
      command: 'echo "line1"; echo "line2"; echo "line3"',
    })
    expect(result.text).toContain('line1')
    expect(result.text).toContain('line2')
    expect(result.text).toContain('line3')
  })

  it('uses cwd as working directory', async () => {
    await mkdir(join(tmpDir, 'subdir'))
    const subTool = createBashTool(join(tmpDir, 'subdir'))
    const subExec = (params: Record<string, unknown>) =>
      // biome-ignore lint/suspicious/noExplicitAny: test helper
      (subTool as any).execute(params)

    const result = await subExec({ command: 'pwd' })
    expect(result.text.trim()).toContain('subdir')
  })

  it('passes environment variables through', async () => {
    const result = await exec({ command: 'echo $HOME' })
    expect(result.isError).toBeUndefined()
    expect(result.text.trim().length).toBeGreaterThan(0)
  })
})

describe('filesystem_bash shell invocation', () => {
  it('hands cmd.exe the command verbatim so inner quotes survive', () => {
    const command = 'cd "C:\\Users\\John Smith" && git commit -m "a b"'
    expect(shellInvocation(command, 'win32')).toEqual({
      argv: ['cmd.exe', '/d', '/s', '/c', `"${command}"`],
      windowsVerbatimArguments: true,
    })
  })

  it('passes the command as one argument to the POSIX shell', () => {
    const { argv, windowsVerbatimArguments } = shellInvocation(
      'echo "a b"',
      'darwin',
    )
    expect(argv.slice(1)).toEqual(['-c', 'echo "a b"'])
    expect(windowsVerbatimArguments).toBe(false)
  })
})

describe.skipIf(process.platform === 'win32')('filesystem_bash timeout', () => {
  it('returns on timeout even when a child of the shell holds the output', async () => {
    const dir = join(
      tmpdir(),
      `fs-bash-tree-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    )
    await mkdir(dir, { recursive: true })
    try {
      // The trailing echo keeps the shell from exec-ing sleep, so killing
      // only the shell would leave sleep holding stdout for 30 seconds.
      const tool = createBashTool(dir)
      const started = Date.now()
      // biome-ignore lint/suspicious/noExplicitAny: test helper
      const result = await (tool as any).execute({
        command: 'sleep 30; echo after',
        timeout: 1,
      })
      expect(result.isError).toBe(true)
      expect(result.text).toContain('timed out')
      expect(Date.now() - started).toBeLessThan(8_000)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  }, 15_000)
  it('stops the command when the user stops the run', async () => {
    const stop = new AbortController()
    const started = Date.now()
    // biome-ignore lint/suspicious/noExplicitAny: test helper
    const running = (createBashTool(tmpdir()) as any).execute(
      { command: 'echo begun; sleep 6; echo after', timeout: 8 },
      { abortSignal: stop.signal },
    )
    setTimeout(() => stop.abort(), 300)
    const result = await running
    expect(Date.now() - started).toBeLessThan(4_000)
    expect(result.isError).toBe(true)
    expect(result.text).toContain('stopped')
    expect(result.text).toContain('begun')
    expect(result.text).not.toContain('after')
  }, 15_000)
})

describe.if(process.platform === 'win32')('stopping on Windows', () => {
  // The shell has ended by then; what it started still holds the output.
  const LEFTOVER = 'echo before& start /b ping -n 9 127.0.0.1'
  type Result = Promise<{ text: string; isError?: boolean }>
  const start = (timeout: number, abortSignal?: AbortSignal): Result =>
    // biome-ignore lint/suspicious/noExplicitAny: test helper
    (createBashTool(tmpdir()) as any).execute(
      { command: LEFTOVER, timeout },
      { abortSignal },
    )

  it('returns at the time limit when only a background process is left', async () => {
    const started = Date.now()
    const result = await start(1)
    expect(result.isError).toBe(true)
    expect(result.text).toContain('timed out')
    expect(result.text).toContain('before')
    expect(Date.now() - started).toBeLessThan(2_500)
  }, 15_000)

  it('returns at once on Stop when only a background process is left', async () => {
    const stop = new AbortController()
    const running = start(8, stop.signal)
    await Bun.sleep(400)
    const stopped = Date.now()
    stop.abort()
    const result = await running
    expect(Date.now() - stopped).toBeLessThan(1_000)
    expect(result.text).toContain('stopped by the user')
    expect(result.text).toContain('before')
  }, 15_000)
})

import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { randomUUID } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildServerTools } from '../../../src/api/services/mcp/server-tools'
import { sandboxToolNames } from '../../../src/tools/sandbox/ai-sdk-tools'
import {
  buildMacosSandboxProfile,
  fullAccessEnv,
  runSandboxCommand,
  sandboxConfinementSupported,
  sandboxEnv,
  shellArgv,
} from '../../../src/tools/sandbox/exec'
import { sandboxServerToolFactories } from '../../../src/tools/sandbox/mcp-tools'
import {
  runSandboxExec,
  runSandboxList,
  runSandboxRead,
  runSandboxWrite,
} from '../../../src/tools/sandbox/operations'
import {
  ensureSandboxWorkspace,
  sandboxDirName,
  sandboxRead,
} from '../../../src/tools/sandbox/workspace'

const previous = process.env.ROO_DIR
let stateDir: string
const conversationId = `conv-${randomUUID()}`
const isMac = sandboxConfinementSupported()
const isWindows = process.platform === 'win32'

beforeAll(() => {
  stateDir = mkdtempSync(join(tmpdir(), 'sandbox-test-'))
  process.env.ROO_DIR = stateDir
})
afterAll(() => {
  if (previous === undefined) delete process.env.ROO_DIR
  else process.env.ROO_DIR = previous
  rmSync(stateDir, { recursive: true, force: true })
})

describe('sandbox workspace', () => {
  it('gives each conversation its own directory under the data dir', async () => {
    const root = await ensureSandboxWorkspace(conversationId)
    expect(root.endsWith(join('sandbox', conversationId))).toBe(true)
    expect(sandboxDirName('../../etc')).toMatch(/^[0-9a-f]{32}$/)
  })

  it('writes, appends, reads and lists files', async () => {
    expect(
      (
        await runSandboxWrite(conversationId, {
          path: 'data/a.txt',
          content: 'one',
        })
      ).isError,
    ).toBeFalsy()
    await runSandboxWrite(conversationId, {
      path: 'data/a.txt',
      content: '+two',
      append: true,
    })
    expect(
      (await runSandboxRead(conversationId, { path: 'data/a.txt' })).text,
    ).toBe('one+two')
    const listing = await runSandboxList(conversationId, { recursive: true })
    expect(listing.text).toContain('data/')
    expect(listing.text).toContain('data/a.txt (7 bytes)')
  })

  it('reports a missing, unreadable or non-folder path instead of empty', async () => {
    const id = `conv-${randomUUID()}`
    const root = await ensureSandboxWorkspace(id)
    const missing = await runSandboxList(
      id,
      { path: join(root, 'missing-dir') },
      { fullAccess: true },
    )
    expect(missing.isError).toBe(true)
    expect(missing.text).not.toContain('(empty)')

    const file = join(root, 'note.txt')
    writeFileSync(file, 'x')
    const notFolder = await runSandboxList(
      id,
      { path: file },
      { fullAccess: true },
    )
    expect(notFolder.isError).toBe(true)
    expect(notFolder.text).not.toContain('(empty)')

    if (process.platform !== 'win32' && process.getuid?.() !== 0) {
      const locked = join(root, 'locked')
      mkdirSync(locked)
      writeFileSync(join(locked, 'inside.txt'), 'x')
      chmodSync(locked, 0o000)
      try {
        const lockedResult = await runSandboxList(
          id,
          { path: locked },
          { fullAccess: true },
        )
        expect(lockedResult.isError).toBe(true)
        expect(lockedResult.text).not.toContain('(empty)')
        const recursive = await runSandboxList(
          id,
          { recursive: true },
          { fullAccess: true },
        )
        expect(recursive.isError).toBeFalsy()
        expect(recursive.text).toContain('locked/ (could not read:')
        expect(recursive.text).not.toContain('inside.txt')
      } finally {
        chmodSync(locked, 0o700)
      }
    }
  })

  it('names a folder that is read as a file', async () => {
    await runSandboxWrite(conversationId, { path: 'notes/a.txt', content: '' })
    const result = await runSandboxRead(conversationId, { path: 'notes' })
    expect(result.isError).toBe(true)
    expect(result.text).toBe('notes is a directory; use sandbox_list.')
  })

  it('reads western-encoded and UTF-16 text as text', async () => {
    const root = await ensureSandboxWorkspace(conversationId)
    writeFileSync(join(root, 'l1.csv'), Buffer.from('Name\nZo\xeb\n', 'latin1'))
    const western = await runSandboxRead(conversationId, { path: 'l1.csv' })
    expect(western.text).toBe('Name\nZoë\n')

    const utf16 = Buffer.concat([
      Buffer.from([0xff, 0xfe]),
      Buffer.from('Café ☕\n', 'utf16le'),
    ])
    writeFileSync(join(root, 'utf16.txt'), utf16)
    const decoded = await runSandboxRead(conversationId, { path: 'utf16.txt' })
    expect(decoded.text).toBe('Café ☕\n')
  })

  it('does not cut an emoji in half between read chunks', async () => {
    const root = await ensureSandboxWorkspace(conversationId)
    writeFileSync(join(root, 'emoji.txt'), 'ab😀cd')
    const first = await sandboxRead(root, 'emoji.txt', 0, 3)
    expect(first).toBe('ab\n\n[4 more characters; read again with offset=2]')
    const next = await sandboxRead(root, 'emoji.txt', 2, 3)
    expect(next).toBe('😀c\n\n[1 more characters; read again with offset=5]')
  })

  it('reports a large binary file without reading all of it', async () => {
    const id = `conv-${randomUUID()}`
    const root = await ensureSandboxWorkspace(id)
    const big = join(root, 'big.bin')
    writeFileSync(big, '')
    truncateSync(big, 128 * 1024 * 1024)
    const before = process.memoryUsage().rss
    const result = await runSandboxRead(id, { path: big }, { fullAccess: true })
    expect(result.isError).toBeFalsy()
    expect(result.text).toBe(
      `${big} is a binary file (134217728 bytes); it cannot be shown as text.`,
    )
    expect(process.memoryUsage().rss - before).toBeLessThan(64 * 1024 * 1024)
  })

  it('names a missing working folder instead of blaming the shell', async () => {
    const outside = mkdtempSync(join(stateDir, 'cwd-'))
    try {
      const missing = join(outside, 'no-such-folder')
      const result = await runSandboxExec(
        conversationId,
        { command: 'echo hi', cwd: missing },
        undefined,
        { fullAccess: true },
      )
      expect(result.isError).toBe(true)
      expect(result.text).toBe(`Working directory ${missing} does not exist.`)

      const file = join(outside, 'a-file.txt')
      writeFileSync(file, 'x')
      const notFolder = await runSandboxExec(
        conversationId,
        { command: 'echo hi', cwd: file },
        undefined,
        { fullAccess: true },
      )
      expect(notFolder.isError).toBe(true)
      expect(notFolder.text).toBe(`Working directory ${file} is not a folder.`)
    } finally {
      rmSync(outside, { recursive: true, force: true })
    }
  })

  it('rejects traversal, absolute paths and symlink escapes', async () => {
    const outside = await runSandboxWrite(conversationId, {
      path: '../escape.txt',
      content: 'x',
    })
    expect(outside.isError).toBe(true)
    const absolute = await runSandboxRead(conversationId, {
      path: '/etc/hosts',
    })
    expect(absolute.isError).toBe(true)
    const root = await ensureSandboxWorkspace(conversationId)
    symlinkSync(stateDir, join(root, 'link'))
    const viaLink = await runSandboxWrite(conversationId, {
      path: 'link/owned.txt',
      content: 'x',
    })
    expect(viaLink.isError).toBe(true)
    expect(existsSync(join(stateDir, 'owned.txt'))).toBe(false)
  })

  it.each([false, true])(
    'follows a link to a missing file only inside (append: %p)',
    async (append) => {
      const id = `conv-${randomUUID()}`
      const root = await ensureSandboxWorkspace(id)
      const escaped = join(stateDir, `escaped-${append}.txt`)
      symlinkSync(escaped, join(root, 'out'))
      symlinkSync('out', join(root, 'chain'))
      symlinkSync('new/note.txt', join(root, 'in'))
      for (const path of ['out', 'chain']) {
        const refused = await runSandboxWrite(id, {
          path,
          content: 'x',
          append,
        })
        expect(refused.isError).toBe(true)
        expect(refused.text).toContain('outside the selected workspace')
      }
      expect(existsSync(escaped)).toBe(false)

      const result = await runSandboxWrite(id, {
        path: 'in',
        content: 'x',
        append,
      })
      expect(result.isError).toBeFalsy()
      expect(readFileSync(join(root, 'new/note.txt'), 'utf-8')).toBe('x')
    },
  )

  it('still follows links anywhere in full access', async () => {
    const id = `conv-${randomUUID()}`
    const root = await ensureSandboxWorkspace(id)
    const target = join(stateDir, 'full-access.txt')
    symlinkSync(target, join(root, 'out'))
    symlinkSync(stateDir, join(root, 'folder'))
    for (const path of ['out', 'folder/full-access.txt']) {
      await runSandboxWrite(
        id,
        { path, content: 'x', append: true },
        { fullAccess: true },
      )
    }
    expect(readFileSync(target, 'utf-8')).toBe('xx')
  })

  it('needs a conversation', async () => {
    const result = await runSandboxList(undefined, {})
    expect(result.isError).toBe(true)
    expect(result.text).toContain('needs a conversation')
  })
})

describe('sandbox exposure', () => {
  it('offers exec only in full-access mode', () => {
    expect(
      sandboxToolNames({
        conversationId,
        accessMode: 'auto',
        confinementSupported: false,
      }),
    ).not.toContain('sandbox_exec')
    expect(
      sandboxToolNames({
        conversationId,
        accessMode: 'full',
        confinementSupported: false,
      }),
    ).toContain('sandbox_exec')
    expect(
      sandboxToolNames({
        conversationId,
        accessMode: 'auto',
        confinementSupported: true,
      }),
    ).not.toContain('sandbox_exec')
  })

  it('passes commands a minimal environment without server secrets', () => {
    const env = sandboxEnv(
      {
        PATH: '/usr/bin',
        HOME: '/Users/x',
        OPENAI_API_KEY: 'sk-test',
        ROO_DIR: '/secret',
      },
      'win32',
    )
    expect(env).toEqual({ PATH: '/usr/bin', HOME: '/Users/x' })
  })

  it('gives macOS commands a UTF-8 locale when the server has none', () => {
    for (const source of [
      { PATH: '/usr/bin', HOME: '/Users/x' },
      { PATH: '/usr/bin', HOME: '/Users/x', LANG: '' },
    ]) {
      expect(sandboxEnv(source, 'darwin')).toMatchObject({
        PATH: '/usr/bin',
        HOME: '/Users/x',
        LANG: 'en_US.UTF-8',
      })
    }
    for (const key of ['LANG', 'LC_ALL', 'LC_CTYPE']) {
      const env = sandboxEnv(
        { PATH: '/usr/bin', HOME: '/Users/x', [key]: 'fr_FR.UTF-8' },
        'darwin',
      )
      expect(env[key]).toBe('fr_FR.UTF-8')
      if (key !== 'LANG') expect(env.LANG).toBeUndefined()
    }
  })

  it('keeps only read/list in read-only /mcp catalogues and never serves exec', () => {
    expect(
      sandboxServerToolFactories().map(
        (factory) => factory({ getBrowserContext: () => undefined }).name,
      ),
    ).toEqual(['sandbox_write', 'sandbox_read', 'sandbox_list'])
    const readOnly = buildServerTools(
      { conversationId, getBrowserContext: () => undefined },
      true,
    ).map((tool) => tool.name)
    expect(readOnly).toContain('sandbox_read')
    expect(readOnly).toContain('sandbox_list')
    expect(readOnly).not.toContain('sandbox_write')
    expect(readOnly).not.toContain('sandbox_exec')
  })
})

describe('sandbox shell argv', () => {
  it('hands cmd.exe the command verbatim so inner quotes survive', () => {
    const command = 'type "C:\\Users\\John Smith\\a.txt" && echo "done"'
    expect(shellArgv(command, 'win32')).toEqual([
      'cmd.exe',
      '/d',
      '/s',
      '/c',
      `"${command}"`,
    ])
  })

  it('passes the command as one sh -c argument on POSIX', () => {
    expect(shellArgv('echo "a b"', 'darwin')).toEqual([
      '/bin/sh',
      '-c',
      'echo "a b"',
    ])
  })
})

describe('sandbox_exec', () => {
  it('builds a profile that denies writes except the allowed dirs', () => {
    const profile = buildMacosSandboxProfile([
      '/x/ws',
      '/private/tmp',
      '/odd "dir"',
    ])
    expect(profile).toContain('(allow default)')
    expect(profile).toContain('(deny file-write*)')
    expect(profile).toContain('(subpath "/x/ws")')
    expect(profile).toContain('(subpath "/dev")')
    expect(profile).toContain('(subpath "/odd \\"dir\\"")')
  })

  it('runs in the workspace and reports exit codes', async () => {
    const ok = await runSandboxExec(conversationId, {
      command: 'echo hello > out.txt && cat out.txt && pwd',
    })
    expect(ok.isError).toBeFalsy()
    expect(ok.text).toContain('Exit code: 0')
    expect(ok.text).toContain('hello')
    expect(ok.text).toContain(sandboxDirName(conversationId))
    const failed = await runSandboxExec(conversationId, {
      command: 'echo boom >&2; exit 3',
    })
    expect(failed.isError).toBe(true)
    expect(failed.text).toContain('Exit code: 3')
    expect(failed.text).toContain('stderr:\nboom')
  })

  it.if(isMac)(
    'denies writes outside the workspace and temp dirs but allows reads',
    async () => {
      // apps/server lives outside /private/tmp and /private/var/folders.
      const target = join(process.cwd(), `.sandbox-escape-${randomUUID()}`)
      try {
        const denied = await runSandboxExec(conversationId, {
          command: `cat /etc/hosts > /dev/null && echo read-ok; echo pwned > '${target}'`,
        })
        expect(denied.text).toContain('read-ok')
        expect(denied.text).toContain('Operation not permitted')
        expect(denied.isError).toBe(true)
        expect(existsSync(target)).toBe(false)
      } finally {
        rmSync(target, { force: true })
      }

      const temp = await runSandboxExec(conversationId, {
        command: 'f=$(mktemp) && echo ok > "$f" && cat "$f" && rm "$f"',
      })
      expect(temp.text).toContain('Exit code: 0')
    },
  )

  it.if(isMac)(
    'denies temp-dir writes when only the workspace is writable',
    async () => {
      const root = await ensureSandboxWorkspace(conversationId)
      const target = join('/private/tmp', `sandbox-escape-${randomUUID()}`)
      try {
        const result = await runSandboxCommand({
          command: `echo x > '${target}'`,
          cwd: root,
          writableDirs: [root],
          confine: true,
        })
        expect(result.exitCode).not.toBe(0)
        expect(existsSync(target)).toBe(false)
      } finally {
        rmSync(target, { force: true })
      }
    },
  )

  it('kills the whole process tree on abort', async () => {
    const marker = `61.${Math.floor(Math.random() * 1e6)}`
    const controller = new AbortController()
    const running = runSandboxExec(
      conversationId,
      { command: `sleep ${marker} & sleep ${marker}; wait` },
      controller.signal,
    )
    await Bun.sleep(300)
    controller.abort()
    const result = await running
    expect(result.isError).toBe(true)
    expect(result.text).toContain('Stopped by the user')
    await Bun.sleep(200)
    const survivors = Bun.spawnSync(['pgrep', '-f', `sleep ${marker}`])
      .stdout.toString()
      .trim()
    expect(survivors).toBe('')
  })

  const raceHang = <T>(work: Promise<T>, ms: number): Promise<T | 'hung'> =>
    Promise.race([work, Bun.sleep(ms).then(() => 'hung' as const)])
  const survivorsOf = (marker: string) =>
    Bun.spawnSync(['pgrep', '-f', `sleep ${marker}`])
      .stdout.toString()
      .trim()

  it.if(!isWindows)(
    'Stop kills a command that ignores SIGTERM when its output is redirected',
    async () => {
      const marker = `65.${Math.floor(Math.random() * 1e6)}`
      const root = await ensureSandboxWorkspace(conversationId)
      const pidFile = join(root, `pid-${marker}`)
      const controller = new AbortController()
      const running = runSandboxCommand({
        command: `/bin/sh -c 'trap "" TERM; echo $$ > "${pidFile}"; exec sleep ${marker}' > /dev/null 2>&1`,
        cwd: root,
        confine: false,
        signal: controller.signal,
      })
      const deadline = Date.now() + 5_000
      while (!existsSync(pidFile)) {
        expect(Date.now()).toBeLessThan(deadline)
        await Bun.sleep(20)
      }
      const pid = Number(readFileSync(pidFile, 'utf8').trim())
      try {
        controller.abort()
        expect(await raceHang(running, 4_000)).not.toBe('hung')
        await Bun.sleep(2_500)
        let alive = true
        try {
          process.kill(pid, 0)
        } catch {
          alive = false
        }
        expect(alive).toBe(false)
      } finally {
        try {
          process.kill(pid, 'SIGKILL')
        } catch {
          // Already gone.
        }
      }
    },
    20_000,
  )

  it.if(!isWindows)(
    'hands back when a background process keeps the output open',
    async () => {
      const marker = `62.${Math.floor(Math.random() * 1e6)}`
      let group: number | undefined
      try {
        const started = Date.now()
        const result = await raceHang(
          runSandboxCommand({
            command: `echo start; sleep ${marker} &`,
            cwd: await ensureSandboxWorkspace(conversationId),
            confine: false,
            backgroundDrainMs: 200,
          }),
          10_000,
        )
        expect(result).not.toBe('hung')
        if (result === 'hung') return
        group =
          result.background && 'group' in result.background
            ? result.background.group
            : undefined
        expect(Date.now() - started).toBeLessThan(5_000)
        expect(result.exitCode).toBe(0)
        expect(result.stdout).toContain('start')
        expect(group).toBeNumber()
        // The background process is left running, reachable by its group.
        expect(survivorsOf(marker)).not.toBe('')

        const formatted = await raceHang(
          runSandboxExec(conversationId, {
            command: `sleep ${marker} &`,
          }),
          10_000,
        )
        expect(formatted).not.toBe('hung')
        if (formatted !== 'hung') {
          expect(formatted.isError).toBeFalsy()
          expect(formatted.text).toContain('still running')
          expect(formatted.text).toMatch(/kill -TERM -\d+/)
        }
      } finally {
        if (group) process.kill(-group, 'SIGKILL')
        Bun.spawnSync(['pkill', '-f', `sleep ${marker}`])
      }
    },
    20_000,
  )

  it.if(!isWindows)(
    'Stop reaches background processes after the shell exited',
    async () => {
      const marker = `63.${Math.floor(Math.random() * 1e6)}`
      const controller = new AbortController()
      try {
        const running = runSandboxCommand({
          command: `sleep ${marker} &`,
          cwd: await ensureSandboxWorkspace(conversationId),
          confine: false,
          backgroundDrainMs: 60_000,
          signal: controller.signal,
        })
        await Bun.sleep(300)
        controller.abort()
        const result = await raceHang(running, 10_000)
        expect(result).not.toBe('hung')
        await Bun.sleep(200)
        expect(survivorsOf(marker)).toBe('')
      } finally {
        Bun.spawnSync(['pkill', '-f', `sleep ${marker}`])
      }
    },
    20_000,
  )

  // Job control gives the job a process group of its own, as `timeout` does.
  it.if(!isWindows).each([
    ['ends on SIGTERM', '', 200],
    ['ignores SIGTERM', 'trap "" TERM; ', 2_500],
  ])(
    'Stop reaches a command in its own process group that %s',
    async (_name, setup, waitMs) => {
      const marker = `64.${Math.floor(Math.random() * 1e6)}`
      const controller = new AbortController()
      const root = await ensureSandboxWorkspace(conversationId)
      try {
        const running = runSandboxCommand({
          command: `bash -c 'set -m; (${setup}echo > started-${marker}; exec sleep ${marker}) > /dev/null 2>&1 & wait'; echo > next-${marker}`,
          cwd: root,
          confine: false,
          signal: controller.signal,
        })
        const deadline = Date.now() + 10_000
        while (!existsSync(join(root, `started-${marker}`))) {
          expect(Date.now()).toBeLessThan(deadline)
          await Bun.sleep(50)
        }
        controller.abort()
        expect(await raceHang(running, 5_000)).not.toBe('hung')
        await Bun.sleep(waitMs)
        expect(survivorsOf(marker)).toBe('')
        expect(existsSync(join(root, `next-${marker}`))).toBe(false)
      } finally {
        Bun.spawnSync(['pkill', '-KILL', '-f', `sleep ${marker}`])
      }
    },
    20_000,
  )

  it('caps captured output', async () => {
    const root = await ensureSandboxWorkspace(conversationId)
    const result = await runSandboxCommand({
      command: 'i=0; while [ $i -lt 2000 ]; do echo line-$i; i=$((i+1)); done',
      cwd: root,
      confine: false,
      maxCapturedBytes: 1000,
    })
    expect(result.exitCode).toBe(0)
    expect(result.stdout.length).toBeLessThanOrEqual(1000)
    expect(result.stdout).toContain('line-1999')
    expect(result.droppedBytes).toBeGreaterThan(0)
  })

  it('full access lifts the workspace limits: any folder, absolute paths, no confinement', async () => {
    const outside = mkdtempSync(join(process.cwd(), '.sandbox-full-'))
    try {
      const target = join(outside, 'made-by-agent.txt')
      const exec = await runSandboxExec(
        conversationId,
        { command: `echo full > '${target}' && pwd`, cwd: outside },
        undefined,
        { fullAccess: true },
      )
      expect(exec.isError).toBeFalsy()
      expect(exec.text).toContain('Full access: not confined.')
      expect(readFileSync(target, 'utf-8').trim()).toBe('full')

      const wrote = await runSandboxWrite(
        conversationId,
        { path: join(outside, 'nested', 'b.txt'), content: 'abs' },
        { fullAccess: true },
      )
      expect(wrote.isError).toBeFalsy()
      const read = await runSandboxRead(
        conversationId,
        { path: join(outside, 'nested', 'b.txt') },
        { fullAccess: true },
      )
      expect(read.text).toBe('abs')
      const listed = await runSandboxList(
        conversationId,
        { path: outside, recursive: true },
        { fullAccess: true },
      )
      expect(listed.text).toContain(join(outside, 'nested', 'b.txt'))

      // Without full access the same absolute path is refused.
      const refused = await runSandboxRead(conversationId, {
        path: join(outside, 'nested', 'b.txt'),
      })
      expect(refused.isError).toBe(true)
    } finally {
      rmSync(outside, { recursive: true, force: true })
    }
  })

  it('full-access env keeps server secrets out but finds user tools', () => {
    const env = fullAccessEnv({
      PATH: '/usr/bin:/bin',
      HOME: '/Users/x',
      SECRET_TOKEN: 'nope',
    })
    expect(env.SECRET_TOKEN).toBeUndefined()
    if (process.platform !== 'win32') {
      expect(env.PATH?.split(':')).toContain('/opt/homebrew/bin')
      expect(env.PATH?.split(':')).toContain('/Users/x/.bun/bin')
    }
  })
})

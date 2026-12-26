import { afterEach, describe, expect, it } from 'bun:test'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  loadLoginShellPath,
  mergePath,
  resetLoginShellPathCache,
  resolveLoginShellPath,
} from '../../../../src/lib/agents/host-acp/resolve-login-path'

function stubRun(stdout: string | null) {
  const shells: string[] = []
  const run = async (shell: string) => {
    shells.push(shell)
    return stdout
      ? {
          exitCode: 0,
          stdout: `__ROO_PATH__${stdout}__ROO_PATH__`,
          stderr: '',
        }
      : { exitCode: 1, stdout: '', stderr: '' }
  }
  return { run, shells }
}

afterEach(() => {
  resetLoginShellPathCache()
})

describe('loadLoginShellPath', () => {
  it('returns undefined on Windows without spawning a shell', async () => {
    const { run, shells } = stubRun('/should/not/run')
    expect(await loadLoginShellPath({ platform: 'win32', run })).toBeUndefined()
    expect(resolveLoginShellPath({ platform: 'win32' })).toBeUndefined()
    expect(shells).toEqual([])
  })

  it('returns the login-shell PATH on unix and caches it', async () => {
    const { run, shells } = stubRun('/opt/homebrew/bin:/usr/bin')
    const load = () => loadLoginShellPath({ platform: 'darwin', run })
    expect(await Promise.all([load(), load()])).toEqual([
      '/opt/homebrew/bin:/usr/bin',
      '/opt/homebrew/bin:/usr/bin',
    ])
    expect(await load()).toBe('/opt/homebrew/bin:/usr/bin')
    expect(resolveLoginShellPath({ platform: 'darwin' })).toBe(
      '/opt/homebrew/bin:/usr/bin',
    )
    expect(shells).toHaveLength(1)
  })

  it('keeps the known PATH when a refresh fails', async () => {
    await loadLoginShellPath({ platform: 'darwin', run: stubRun('/a').run })
    expect(
      await loadLoginShellPath({
        platform: 'darwin',
        refresh: true,
        run: stubRun(null).run,
      }),
    ).toBe('/a')
    expect(
      await loadLoginShellPath({
        platform: 'darwin',
        refresh: true,
        run: stubRun('/b').run,
      }),
    ).toBe('/b')
  })

  it.skipIf(process.platform === 'win32')(
    'ignores text the shell profile prints before and after the PATH',
    async () => {
      const home = mkdtempSync(join(tmpdir(), 'roo-login-path-'))
      const previous = process.env.HOME
      try {
        writeFileSync(
          join(home, '.profile'),
          'echo "Welcome back"\nPATH=/first/bin:/usr/bin:/bin\ntrap "echo bye" EXIT\n',
        )
        process.env.HOME = home
        expect(await loadLoginShellPath({ env: { SHELL: '/bin/sh' } })).toBe(
          '/first/bin:/usr/bin:/bin',
        )
      } finally {
        process.env.HOME = previous
        rmSync(home, { recursive: true, force: true })
      }
    },
  )

  // The trace goes to stderr and quotes the command, marks and all.
  const shells = ['/bin/bash', '/bin/zsh'].filter(existsSync)
  it.each(shells.flatMap((shell) => ['x', 'v'].map((flag) => [shell, flag])))(
    'reads the PATH, not the trace, when a %s profile does `set -%s`',
    async (shell, flag) => {
      const home = mkdtempSync(join(tmpdir(), 'roo-login-path-'))
      const saved = { HOME: process.env.HOME, ZDOTDIR: process.env.ZDOTDIR }
      try {
        for (const profile of ['.profile', '.zprofile']) {
          writeFileSync(
            join(home, profile),
            `PATH=/first/bin:/usr/bin:/bin\nset -${flag}\n`,
          )
        }
        process.env.HOME = home
        process.env.ZDOTDIR = home
        expect(await loadLoginShellPath({ env: { SHELL: shell } })).toBe(
          '/first/bin:/usr/bin:/bin',
        )
      } finally {
        for (const [name, value] of Object.entries(saved)) {
          if (value === undefined) delete process.env[name]
          else process.env[name] = value
        }
        rmSync(home, { recursive: true })
      }
    },
  )

  // nvm, fnm and others add their folder to .zshrc or .bashrc, which only an
  // interactive shell reads; many a .bashrc also stops early in any other.
  it.each(shells)('reads what %s adds for a terminal window', async (shell) => {
    const home = mkdtempSync(join(tmpdir(), 'roo-login-path-'))
    const saved = { HOME: process.env.HOME, ZDOTDIR: process.env.ZDOTDIR }
    try {
      for (const profile of ['.profile', '.zprofile']) {
        writeFileSync(join(home, profile), 'PATH=/login/bin:/usr/bin:/bin\n')
      }
      writeFileSync(join(home, '.zshrc'), 'PATH=/nvm/bin:$PATH\n')
      writeFileSync(
        join(home, '.bash_profile'),
        '. ~/.profile\ncase $- in *i*) PATH=/nvm/bin:$PATH ;; esac\n',
      )
      process.env.HOME = home
      process.env.ZDOTDIR = home
      expect(await loadLoginShellPath({ env: { SHELL: shell } })).toBe(
        '/nvm/bin:/login/bin:/usr/bin:/bin',
      )
    } finally {
      for (const [name, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[name]
        else process.env[name] = value
      }
      rmSync(home, { recursive: true })
    }
  })

  it('falls back to a plain login shell when an interactive one fails', async () => {
    const run = async (_shell: string, args: string[]) =>
      args[0]?.includes('i')
        ? { exitCode: null, stdout: 'starting tmux', stderr: '' }
        : stubRun('/login/bin').run('')
    expect(await loadLoginShellPath({ platform: 'darwin', run })).toBe(
      '/login/bin',
    )
  })

  it('returns undefined when the login shell fails', async () => {
    const run = async () => {
      throw new Error('boom')
    }
    expect(await loadLoginShellPath({ platform: 'linux', run })).toBeUndefined()
  })

  it('prefers the SHELL from the provided env', async () => {
    const { run, shells } = stubRun('/x')
    await loadLoginShellPath({
      platform: 'linux',
      env: { SHELL: '/bin/zsh' } as NodeJS.ProcessEnv,
      run,
    })
    expect(shells).toEqual(['/bin/zsh'])
  })
})

describe('mergePath', () => {
  it('prepends the login PATH and de-dupes entries', () => {
    expect(mergePath('/a:/b', '/b:/c')).toBe('/a:/b:/c')
  })

  it('tolerates an empty inherited PATH', () => {
    expect(mergePath('/a:/b', '')).toBe('/a:/b')
  })
})

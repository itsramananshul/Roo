import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import * as fsp from 'node:fs/promises'
import {
  chmod,
  lstat,
  mkdtemp,
  readdir,
  readFile,
  readlink,
  realpath,
  rm,
  stat,
  symlink,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  allowChanges,
  BrokenConfigLinkError,
  ConfigNotWritableError,
} from '../../src/errors'
import { applyPlan, readState } from '../../src/io/index'

let workspaceDir: string

beforeEach(async () => {
  workspaceDir = await mkdtemp(join(tmpdir(), 'acpx-io-'))
})

afterEach(async () => {
  await rm(workspaceDir, { recursive: true, force: true })
})

describe('readState', () => {
  test('empty workspace yields an empty manifest and no agent files', async () => {
    const state = await readState(workspaceDir)
    expect(state.manifest.servers).toEqual({})
    expect(state.agents).toEqual([])
    expect(state.manifestPath.endsWith('manifest.json')).toBe(true)
  })

  test('reads manifest when it exists', async () => {
    const manifestPath = join(workspaceDir, 'manifest.json')
    const manifest = {
      version: 1,
      servers: {
        gh: {
          name: 'gh',
          spec: { transport: 'stdio' as const, command: 'gh-mcp' },
          addedAt: '2026-07-06',
          links: {},
        },
      },
    }
    await Bun.write(manifestPath, JSON.stringify(manifest))
    const state = await readState(workspaceDir)
    expect(state.manifest.servers.gh?.name).toBe('gh')
  })

  test('reads per-agent config files when agents are requested with an override', async () => {
    const cursorPath = join(workspaceDir, 'cursor.json')
    await Bun.write(cursorPath, JSON.stringify({ mcpServers: {} }))
    const state = await readState(workspaceDir, ['cursor'], {
      overrides: { cursor: cursorPath },
    })
    expect(state.agents).toHaveLength(1)
    expect(state.agents[0]?.agent).toBe('cursor')
    expect(state.agents[0]?.rawContent).toContain('mcpServers')
    expect(state.agents[0]?.exists).toBe(true)
  })

  test('missing agent config file surfaces as exists: false with empty content', async () => {
    const state = await readState(workspaceDir, ['cursor'], {
      overrides: { cursor: join(workspaceDir, 'nope.json') },
    })
    expect(state.agents[0]?.exists).toBe(false)
    expect(state.agents[0]?.rawContent).toBe('')
  })

  test('empty-but-existing config file surfaces as exists: true', async () => {
    // Regression: `exists` used to be `rawContent.length > 0`, which
    // misclassified an empty file as missing. planRescan then reported
    // spurious "missing" drift for editors that touch a config file
    // empty before writing content.
    const emptyFile = join(workspaceDir, 'empty.json')
    await Bun.write(emptyFile, '')
    const state = await readState(workspaceDir, ['cursor'], {
      overrides: { cursor: emptyFile },
    })
    expect(state.agents[0]?.exists).toBe(true)
    expect(state.agents[0]?.rawContent).toBe('')
  })

  test('parentExists: true when the config file exists', async () => {
    const cursorPath = join(workspaceDir, 'cursor.json')
    await Bun.write(cursorPath, JSON.stringify({ mcpServers: {} }))
    const state = await readState(workspaceDir, ['cursor'], {
      overrides: { cursor: cursorPath },
    })
    expect(state.agents[0]?.exists).toBe(true)
    expect(state.agents[0]?.parentExists).toBe(true)
  })

  test('parentExists: true when only the parent directory exists (file missing)', async () => {
    // The workspaceDir (mkdtemp'd) exists; the file inside it does not.
    // This mirrors a freshly-launched-but-not-configured-yet agent.
    const state = await readState(workspaceDir, ['cursor'], {
      overrides: { cursor: join(workspaceDir, 'not-created-yet.json') },
    })
    expect(state.agents[0]?.exists).toBe(false)
    expect(state.agents[0]?.parentExists).toBe(true)
  })

  test('parentExists: false when neither the file nor its parent exists', async () => {
    const state = await readState(workspaceDir, ['cursor'], {
      overrides: {
        cursor: join(workspaceDir, 'never-created-dir', 'child.json'),
      },
    })
    expect(state.agents[0]?.exists).toBe(false)
    expect(state.agents[0]?.parentExists).toBe(false)
  })
})

describe('applyPlan', () => {
  test('runs writeFile ops with atomic rename', async () => {
    const target = join(workspaceDir, 'nested', 'cursor.json')
    const result = await applyPlan({
      ops: [
        {
          kind: 'writeFile',
          path: target,
          content: '{"mcpServers":{}}',
          ensureDir: true,
        },
      ],
      nextManifest: { version: 1, servers: {} },
    })
    expect(result.writtenPaths).toEqual([target])
    const raw = await readFile(target, 'utf8')
    expect(raw).toBe('{"mcpServers":{}}')
  })

  test('applies multiple writeFile ops in the given order', async () => {
    const a = join(workspaceDir, 'a.json')
    const b = join(workspaceDir, 'b.json')
    await applyPlan({
      ops: [
        { kind: 'writeFile', path: a, content: 'aa' },
        { kind: 'writeFile', path: b, content: 'bb' },
      ],
      nextManifest: { version: 1, servers: {} },
    })
    expect(await readFile(a, 'utf8')).toBe('aa')
    expect(await readFile(b, 'utf8')).toBe('bb')
  })

  test('runs removeFile ops after writeFile ops', async () => {
    const target = join(workspaceDir, 'gone.json')
    await Bun.write(target, 'original')
    await applyPlan({
      ops: [{ kind: 'removeFile', path: target }],
      nextManifest: { version: 1, servers: {} },
    })
    await expect(stat(target)).rejects.toThrow()
  })

  test('removeFile is idempotent when the target does not exist', async () => {
    const missing = join(workspaceDir, 'never-existed.json')
    // Should not throw.
    await applyPlan({
      ops: [{ kind: 'removeFile', path: missing }],
      nextManifest: { version: 1, servers: {} },
    })
  })

  test('empty plan is a no-op', async () => {
    const res = await applyPlan({
      ops: [],
      nextManifest: { version: 1, servers: {} },
    })
    expect(res.writtenPaths).toEqual([])
    expect(res.removedPaths).toEqual([])
  })
})

describe.skipIf(process.platform === 'win32')(
  'applyPlan on an existing config file',
  () => {
    const planFor = (path: string) =>
      ({
        ops: [{ kind: 'writeFile', path, content: '{"a":1}', ensureDir: true }],
      }) as unknown as Parameters<typeof applyPlan>[0]

    test('keeps a private file private', async () => {
      const file = join(workspaceDir, 'config.json')
      await Bun.write(file, '{}')
      await chmod(file, 0o600)
      await applyPlan(planFor(file))
      expect((await stat(file)).mode & 0o777).toBe(0o600)
      expect(await readFile(file, 'utf8')).toBe('{"a":1}')
    })

    test('makes a new file private from the moment it exists', async () => {
      const file = join(workspaceDir, 'new', 'config.json')
      const modesBeforeChmod: number[] = []
      const realChmod = fsp.chmod
      const chmodSpy = spyOn(fsp, 'chmod').mockImplementation(
        async (path, mode) => {
          modesBeforeChmod.push((await stat(path)).mode & 0o777)
          await realChmod(path, mode)
        },
      )
      const umask = process.umask(0)
      try {
        await applyPlan(planFor(file))
      } finally {
        process.umask(umask)
        chmodSpy.mockRestore()
      }
      expect((await stat(file)).mode & 0o777).toBe(0o600)
      expect(modesBeforeChmod).toEqual([0o600])
    })

    test('writes through a symlink instead of replacing it', async () => {
      const target = join(workspaceDir, 'dotfiles.json')
      const link = join(workspaceDir, 'config.json')
      await Bun.write(target, '{}')
      await symlink(target, link)
      await applyPlan(planFor(link))
      expect((await lstat(link)).isSymbolicLink()).toBe(true)
      expect(await readFile(target, 'utf8')).toBe('{"a":1}')
    })

    test.each([
      ['whose folder exists', 'later.json'],
      ['on a drive that is not connected', 'drive/dotfiles/config.json'],
      ['through another link', 'second.json'],
      ['through a folder that is missing', 'gone/../later.json'],
    ])('refuses a link to a missing file %s and leaves it', async (_, to) => {
      const link = join(workspaceDir, 'config.json')
      await symlink(to, link)
      await symlink('drive/config.json', join(workspaceDir, 'second.json'))
      const failure = await applyPlan(planFor(link)).catch((err) => err)
      expect(failure).toBeInstanceOf(BrokenConfigLinkError)
      expect(failure.message).toContain(link)
      expect(failure.message).toContain('is missing')
      expect(await readlink(link)).toBe(to)
      expect((await readdir(workspaceDir)).sort()).toEqual([
        'config.json',
        'second.json',
      ])
    })

    test.each(['itself', 'through a link'])(
      'refuses a read-only file in a writable folder, %s',
      async (how) => {
        const file = join(workspaceDir, 'config.json')
        const link = join(workspaceDir, 'link.json')
        await Bun.write(file, '{}')
        await symlink(file, link)
        await chmod(file, 0o444)
        const path = how === 'itself' ? file : link
        const failure = await applyPlan(planFor(path)).catch((err) => err)
        expect(failure).toBeInstanceOf(ConfigNotWritableError)
        expect(failure.message).toBe(
          how === 'itself'
            ? `Could not change ${file}: the file is read-only. ${allowChanges('file')}`
            : `Could not change ${link}: it is a link to ${await realpath(file)}, which is read-only. ${allowChanges('file')} If another program manages that file, make the change there.`,
        )
        expect(await readFile(file, 'utf8')).toBe('{}')
        expect((await stat(file)).mode & 0o777).toBe(0o444)
        expect((await readdir(workspaceDir)).sort()).toEqual([
          'config.json',
          'link.json',
        ])
      },
    )

    test('says it is a link only of the file itself, not of a folder above', async () => {
      const store = join(workspaceDir, 'store')
      const folder = join(workspaceDir, 'folder')
      const file = join(folder, 'config.json')
      await Bun.write(join(store, 'config.json'), '{}')
      await symlink(store, folder)
      const refused = () => applyPlan(planFor(file)).catch((err) => err.message)
      await chmod(file, 0o444)
      expect(await refused()).toBe(
        `Could not change ${file}: the file is read-only. ${allowChanges('file')}`,
      )
      await chmod(file, 0o644)
      await chmod(store, 0o555)
      try {
        expect(await refused()).toBe(
          `Could not change ${file}: its folder ${await realpath(store)} is read-only. ${allowChanges('folder')}`,
        )
      } finally {
        await chmod(store, 0o755)
      }
    })

    test('names the file when its symlink leads to a read-only folder', async () => {
      const store = join(workspaceDir, 'store')
      const target = join(store, 'config.json')
      const link = join(workspaceDir, 'config.json')
      await Bun.write(target, '{}')
      await symlink(target, link)
      await chmod(store, 0o555)
      try {
        const failure = await applyPlan(planFor(link)).catch((err) => err)
        expect(failure).toBeInstanceOf(ConfigNotWritableError)
        expect(failure.message).toBe(
          `Could not change ${link}: it is a link to ${await realpath(target)}, and the folder that file is in is read-only. ${allowChanges('folder')} If another program manages that file, make the change there.`,
        )
        expect((await lstat(link)).isSymbolicLink()).toBe(true)
        expect(await readFile(link, 'utf8')).toBe('{}')
      } finally {
        await chmod(store, 0o755)
      }
    })
  },
)

test('says how to allow changes on each system', () => {
  expect(allowChanges('file', 'darwin')).toBe(
    'Allow changes to this file (in Finder: Get Info), then try again.',
  )
  expect(allowChanges('file', 'win32')).toBe(
    'Allow changes to this file (right-click it, choose Properties, clear "Read-only"), then try again.',
  )
  expect(allowChanges('folder', 'linux')).toBe(
    'Allow changes to this folder, then try again.',
  )
})

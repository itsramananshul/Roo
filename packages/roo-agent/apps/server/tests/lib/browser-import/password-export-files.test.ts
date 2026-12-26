import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { unlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { PasswordExportFiles } from '../../../src/lib/browser-import/password-csv'

const EXPORT = resolve(
  import.meta.dir,
  '../../__fixtures__/export-passwords.ts',
)
const LOGINS = [{ url: 'https://a.example/', username: 'a', password: 'fake' }]

let base: string
const children: ReturnType<typeof Bun.spawn>[] = []

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'roo-export-test-'))
})

afterEach(async () => {
  for (const child of children.splice(0)) {
    child.kill('SIGKILL')
    await child.exited
  }
  rmSync(base, { recursive: true, force: true })
})

/** Stands for a file another program has open: deleting fails until closed. */
function holder() {
  const open = new Set<string>()
  return {
    open,
    unlink: async (path: string) => {
      if (open.has(path)) {
        throw Object.assign(new Error('EBUSY: fake'), { code: 'EBUSY' })
      }
      await unlink(path)
    },
  }
}

/** Exports in a process of its own, which keeps running. */
async function otherRooExport() {
  const child = Bun.spawn([process.execPath, EXPORT, base], {
    stdout: 'pipe',
    stderr: 'inherit',
    windowsHide: true,
  })
  children.push(child)
  const { value } = await child.stdout.getReader().read()
  return { child, file: new TextDecoder().decode(value).trim() }
}

/** The file an export left behind when its Roo was killed. */
async function crashedExport(): Promise<string> {
  const { child, file } = await otherRooExport()
  child.kill('SIGKILL')
  await child.exited
  return file
}

/** Setting the clock back a day dates every file a day ahead. */
function dateAhead(file: string): void {
  const date = new Date(Date.now() + 86_400_000)
  utimesSync(file, date, date)
}

describe('exported password files', () => {
  it('are tried again after a crash until they can be deleted', async () => {
    const file = await crashedExport()
    expect(existsSync(file)).toBe(true)
    const held = holder()
    held.open.add(file)
    const next = new PasswordExportFiles(base, 50, held.unlink)
    await next.sweepLeftovers()
    await Bun.sleep(120)
    expect(existsSync(file)).toBe(true)
    held.open.clear()
    await Bun.sleep(200)
    expect(readdirSync(base)).toEqual([])
  })

  it('left by a crash are deleted by Done, which says when it cannot', async () => {
    const file = await crashedExport()
    const held = holder()
    held.open.add(file)
    const next = new PasswordExportFiles(base, 60_000, held.unlink)
    await next.sweepLeftovers()
    const { files } = await next.write('Brave', LOGINS)
    await expect(next.clear()).rejects.toThrow('EBUSY')
    // One file that is held does not keep the others.
    expect(existsSync(files[0])).toBe(false)
    expect(existsSync(file)).toBe(true)
    held.open.clear()
    expect(await next.clear()).toBe(1)
    expect(readdirSync(base)).toEqual([])
  })

  it('are still found when several starts could not delete them', async () => {
    const file = await crashedExport()
    const held = holder()
    held.open.add(file)
    for (let start = 0; start < 3; start++) {
      await new PasswordExportFiles(base, 60_000, held.unlink).sweepLeftovers()
      expect(existsSync(file)).toBe(true)
    }
    await new PasswordExportFiles(base, 60_000).sweepLeftovers()
    expect(readdirSync(base)).toEqual([])
  })

  it('are tried again while Roo keeps running', async () => {
    const held = holder()
    const exports = new PasswordExportFiles(base, 50, held.unlink)
    const { files } = await exports.write('Google Chrome', LOGINS)
    held.open.add(files[0])
    await expect(exports.clear()).rejects.toThrow('EBUSY')
    held.open.clear()
    await Bun.sleep(200)
    expect(readdirSync(base)).toEqual([])
  })

  it('of another open Roo stay when this one starts, finishes or sweeps', async () => {
    const { file, child } = await otherRooExport()
    const second = new PasswordExportFiles(base, 60_000)
    await second.sweepLeftovers()
    await second.write('Brave', LOGINS)
    expect(await second.clear()).toBe(1)
    await second.sweepLeftovers()
    expect(existsSync(file)).toBe(true)
    // Once that Roo is gone, the next start removes them at once.
    child.kill('SIGKILL')
    await child.exited
    await new PasswordExportFiles(base, 60_000).sweepLeftovers()
    expect(readdirSync(base)).toEqual([])
  })

  it('go when they are too old, whoever has the process number now', async () => {
    // The Roo that wrote them crashed and another program got its number.
    const { file } = await otherRooExport()
    await new PasswordExportFiles(base, 300).sweepLeftovers()
    expect(existsSync(file)).toBe(true)
    await Bun.sleep(900)
    expect(readdirSync(base)).toEqual([])
  })

  it('of another open Roo stay when the clock was set back after it made them', async () => {
    const { file } = await otherRooExport()
    dateAhead(file)
    await new PasswordExportFiles(base, 60_000).sweepLeftovers()
    expect(existsSync(file)).toBe(true)
  })

  it('go when the clock was set back, whoever has the process number now', async () => {
    // Its Roo crashed and another program got its number: gone after a TTL.
    const { file } = await otherRooExport()
    dateAhead(file)
    await new PasswordExportFiles(base, 300).sweepLeftovers()
    expect(existsSync(file)).toBe(true)
    await Bun.sleep(900)
    expect(readdirSync(base)).toEqual([])

    // Nobody has the number: gone at once.
    dateAhead(await crashedExport())
    await new PasswordExportFiles(base, 60_000).sweepLeftovers()
    expect(readdirSync(base)).toEqual([])
  })

  it('of an older version, which name no process, go when they are old', async () => {
    const folder = join(base, 'roo-password-import-a1B2c3')
    mkdirSync(folder)
    const file = join(folder, 'Passwords from Google Chrome.csv')
    writeFileSync(file, 'fake')
    await new PasswordExportFiles(base, 60_000).sweepLeftovers()
    expect(existsSync(file)).toBe(true)
    const old = new Date(Date.now() - 120_000)
    utimesSync(file, old, old)
    await new PasswordExportFiles(base, 60_000).sweepLeftovers()
    expect(readdirSync(base)).toEqual([])
  })

  it('are the only files that are deleted', async () => {
    const file = await crashedExport()
    const folder = dirname(file)
    const other = join(base, 'roo-password-import-notes')
    const target = join(base, 'elsewhere')
    const csv = basename(file)
    mkdirSync(other)
    mkdirSync(target)
    mkdirSync(join(folder, 'Passwords from Safari.csv'))
    const link = join(base, 'roo-password-import-AAAAAA')
    symlinkSync(target, link, 'junction')
    const kept = [
      join(folder, 'my notes.txt'),
      join(folder, 'Passwords from Microsoft Edge - Copy.csv'),
      join(folder, 'Passwords from work.csv'),
      join(folder, 'Passwords from Safari.csv'),
      join(other, csv),
      join(target, csv),
      join(base, csv),
    ]
    for (const path of kept) if (!existsSync(path)) writeFileSync(path, 'mine')
    const part = join(folder, 'Passwords from Google Chrome (part 2 of 12).csv')
    writeFileSync(part, 'fake')

    const next = new PasswordExportFiles(base, 60_000)
    await next.sweepLeftovers()
    const own = await next.write('Brave', LOGINS)
    const beside = join(own.directory, 'my notes.txt')
    writeFileSync(beside, 'mine')
    await next.clear()

    expect([file, part, ...own.files].filter(existsSync)).toEqual([])
    expect([...kept, beside, link].filter((path) => !existsSync(path))).toEqual(
      [],
    )
    // Nothing of Roo's is left there, so it is not tried again.
    expect(await next.clear()).toBe(0)
  })

  // Only Windows refuses to delete a file another program (Excel, say) has open.
  it.if(process.platform === 'win32')(
    'are deleted once the program that has them open closes them',
    async () => {
      const file = await crashedExport()
      const program = Bun.spawn(
        [
          'powershell.exe',
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          "$f = [IO.File]::Open($env:HELD, 'Open', 'Read', 'Read'); 'open'; Start-Sleep 30",
        ],
        {
          env: { ...process.env, HELD: file },
          stdout: 'pipe',
          windowsHide: true,
        },
      )
      children.push(program)
      await program.stdout.getReader().read()
      const next = new PasswordExportFiles(base, 200)
      await next.sweepLeftovers()
      await expect(next.clear()).rejects.toThrow()
      expect(existsSync(file)).toBe(true)
      program.kill('SIGKILL')
      await program.exited
      await Bun.sleep(700)
      expect(readdirSync(base)).toEqual([])
    },
    20_000,
  )
})

import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BrowserImportService } from '../../../src/lib/browser-import/browser-import-service'
import { PasswordExportFiles } from '../../../src/lib/browser-import/password-csv'
import {
  createOwnerOnlyFolder,
  OwnerOnlyError,
  writeOwnerOnlyFile,
} from '../../../src/lib/windows-owner-only'

const isWindows = process.platform === 'win32'
const LOGINS = [{ url: 'https://a.example/', username: 'a', password: 'fake' }]
const EVERYONE = 'S-1-1-0'

let base: string

/** Runs a Windows program without a window and returns what it prints. */
function run(...command: string[]): string {
  const { stdout, exitCode } = Bun.spawnSync(command, { windowsHide: true })
  if (exitCode !== 0) throw new Error(`${command[0]} failed`)
  return stdout.toString()
}

interface Rights {
  /** False when the folder above can add to them. */
  own: boolean
  accounts: string[]
}

/** The rights Windows itself reports, by account number, and this user's. */
function rightsOf(...paths: string[]): { me: string; rights: Rights[] } {
  const list = paths.map((path) => `'${path.replaceAll("'", "''")}'`).join(',')
  const script = `$sid = [System.Security.Principal.SecurityIdentifier]
  $rights = @(foreach ($path in ${list}) {
    $acl = Get-Acl -LiteralPath $path
    @{ own = $acl.AreAccessRulesProtected
       accounts = @($acl.GetAccessRules($true, $true, $sid) |
         ForEach-Object { $_.IdentityReference.Value } | Sort-Object) }
  })
  $me = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
  ConvertTo-Json -Compress -Depth 4 @{ me = $me; rights = $rights }`
  return JSON.parse(
    run('powershell.exe', '-NoProfile', '-NonInteractive', '-Command', script),
  )
}

describe.if(isWindows)('exported passwords on Windows', () => {
  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), 'roo-export-rights-'))
    // A temp folder that lets other accounts in, as other programs make it.
    run('icacls.exe', base, '/grant', `*${EVERYONE}:(OI)(CI)M`)
  })

  afterEach(() => {
    rmSync(base, { recursive: true, force: true })
  })

  it('are for the user, the system and administrators only', async () => {
    const exports = new PasswordExportFiles(base, 60_000)
    const { directory, files } = await exports.write('Brave', LOGINS)
    const { me, rights } = rightsOf(base, directory, files[0] ?? '')
    const [above, folder, file] = rights
    expect(above?.accounts).toContain(EVERYONE)

    const allowed = ['S-1-5-18', 'S-1-5-32-544', me].sort()
    expect(folder).toEqual({ own: true, accounts: allowed })
    expect(file).toEqual({ own: true, accounts: allowed })
    expect(readFileSync(files[0] ?? '', 'utf8')).toBe(
      'name,url,username,password,note\na.example,https://a.example/,a,fake,\n',
    )
    expect(await exports.clear()).toBe(1)
    expect(readdirSync(base)).toEqual([])
  })

  it('never replace a file that is already there', () => {
    const folder = join(base, 'folder')
    createOwnerOnlyFolder(folder)
    expect(() => createOwnerOnlyFolder(folder)).toThrow()
    writeOwnerOnlyFile(join(folder, 'ü 密.csv'), 'one')
    expect(() => writeOwnerOnlyFile(join(folder, 'ü 密.csv'), 'two')).toThrow()
    expect(readFileSync(join(folder, 'ü 密.csv'), 'utf8')).toBe('one')
    writeOwnerOnlyFile(join(folder, 'empty.csv'), '')
    expect(readFileSync(join(folder, 'empty.csv'), 'utf8')).toBe('')
  })

  it('are not written when the rights cannot be set', () => {
    // Stands for a drive that keeps no rights, such as a FAT memory stick.
    const file = join(base, 'Passwords from Brave.csv')
    const reported = () => 'D:(A;;FA;;;WD)'
    expect(() => writeOwnerOnlyFile(file, 'fake', reported)).toThrow('private')
    expect(readdirSync(base)).toEqual([])
    expect(() => createOwnerOnlyFolder(join(base, 'x'), reported)).toThrow(
      'private',
    )
    expect(readdirSync(base)).toEqual([])
  })
})

describe('an export that cannot be kept private', () => {
  it('says so in plain words and names no path', async () => {
    const service = new BrowserImportService({
      passwordFiles: new PasswordExportFiles(
        tmpdir(),
        60_000,
        undefined,
        () => {
          throw new OwnerOnlyError('folder')
        },
      ),
    })
    const attempt = (
      service as unknown as {
        writeLogins(browser: unknown, result: unknown): Promise<unknown>
      }
    ).writeLogins({ name: 'Brave' }, { logins: LOGINS, skipped: 0 })
    await expect(attempt).rejects.toMatchObject({
      code: 'not-private',
      message: expect.stringContaining('did not write'),
    })
  })
})

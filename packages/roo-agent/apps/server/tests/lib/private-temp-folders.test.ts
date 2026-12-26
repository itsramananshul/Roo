import { Database } from 'bun:sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { OwnerOnlyError } from '@roo/shared/windows-owner-only'
import { BrowserImportService } from '../../src/lib/browser-import/browser-import-service'
import { readSqliteCopy } from '../../src/lib/browser-import/files'
import {
  type HelperRunner,
  LocalTranscriptionService,
} from '../../src/lib/transcription/local-transcription'

const EVERYONE = 'S-1-1-0'
const PACKAGES = resolve(import.meta.dir, '../../../..')

/** Runs a Windows program without a window and returns what it prints. */
function run(...command: string[]): string {
  const { stdout, exitCode } = Bun.spawnSync(command, { windowsHide: true })
  if (exitCode !== 0) throw new Error(`${command[0]} failed`)
  return stdout.toString()
}

/** The accounts Windows lets into each file or folder below `folder`. */
function accountsBelow(folder: string): Record<string, string[]> {
  const script = `$sid = [System.Security.Principal.SecurityIdentifier]
  $found = @{}
  Get-ChildItem -LiteralPath '${folder.replaceAll("'", "''")}' -Recurse -Force |
    ForEach-Object {
      $found[$_.Name] = @((Get-Acl -LiteralPath $_.FullName).GetAccessRules(
        $true, $true, $sid) | ForEach-Object { $_.IdentityReference.Value })
    }
  ConvertTo-Json -Compress -Depth 3 $found`
  return JSON.parse(
    run('powershell.exe', '-NoProfile', '-NonInteractive', '-Command', script),
  )
}

describe.if(process.platform === 'win32')('temporary copies on Windows', () => {
  let base: string
  let temp: string
  const before = { TEMP: process.env.TEMP, TMP: process.env.TMP }

  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), 'roo-private-temp-'))
    temp = join(base, 'temp')
    run('icacls.exe', base, '/grant', `*${EVERYONE}:(OI)(CI)M`)
    // A temp folder that lets other accounts in, as other programs make it.
    run('cmd.exe', '/d', '/c', 'mkdir', temp)
    process.env.TEMP = temp
    process.env.TMP = temp
  })

  afterEach(() => {
    Object.assign(process.env, before)
    rmSync(base, { recursive: true, force: true })
  })

  it("of another browser's database let nobody else in", async () => {
    const source = join(base, 'Login Data')
    const original = new Database(source)
    original.run('PRAGMA journal_mode = WAL')
    original.run("CREATE TABLE logins AS SELECT 'fake' AS name")
    const seen = await readSqliteCopy(source, (copy) => ({
      row: copy.query('SELECT name FROM logins').get(),
      accounts: accountsBelow(temp),
    }))
    original.close()
    expect(seen.row).toEqual({ name: 'fake' })
    const names = Object.keys(seen.accounts)
    expect(names).toContain('db.sqlite')
    expect(names).toContain('db.sqlite-wal')
    for (const name of names) {
      expect(seen.accounts[name]).toHaveLength(3)
      expect(seen.accounts[name]).not.toContain(EVERYONE)
    }
    expect(accountsBelow(base)['Login Data']).toContain(EVERYONE)
    expect(readdirSync(temp)).toEqual([])
  })

  it('of spoken words let nobody else in', async () => {
    let accounts: Record<string, string[]> = {}
    const runHelper: HelperRunner = async () => {
      accounts = accountsBelow(temp)
      return { exitCode: 0, result: { texts: ['hallo'] }, stdout: '' }
    }
    // The helper for this exists on Macs only.
    const service = new LocalTranscriptionService({
      platform: 'darwin',
      runHelper,
      helperPath: '/res/bin/roo-transcribe',
    })
    await service.translate({ texts: ['hello'], to: 'de' })
    expect(accounts['texts.json']).toHaveLength(3)
    expect(accounts['texts.json']).not.toContain(EVERYONE)
    expect(readdirSync(temp)).toEqual([])
  })
})

it('no temporary folder takes over the rights of the shared one', async () => {
  const open: string[] = []
  for (const pattern of ['apps/server/src/**/*.ts', 'packages/*/src/**/*.ts']) {
    for await (const file of new Bun.Glob(pattern).scan(PACKAGES)) {
      if (file.includes('.test.')) continue
      const text = await Bun.file(join(PACKAGES, file)).text()
      if (/mkdtemp(Sync)?\(\s*join\(\s*tmpdir\(\)/.test(text)) open.push(file)
    }
  }
  expect(open).toEqual([])
})

it('an import that cannot be kept private says so and names no path', async () => {
  const service = new BrowserImportService() as unknown as {
    whileClosed(name: string, read: () => Promise<unknown>): Promise<unknown>
  }
  const attempt = service.whileClosed('Brave', async () => {
    throw new OwnerOnlyError('folder')
  })
  await expect(attempt).rejects.toMatchObject({
    code: 'not-private',
    message: expect.stringContaining('did not import'),
  })
})
